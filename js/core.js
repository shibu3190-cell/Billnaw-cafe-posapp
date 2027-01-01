// ============================================================
// 🛠️ JS/CORE.JS - Core State, IndexedDB, GST Engine & Image Compressor
// ============================================================

// Date & Time Display
const topbarDateEl = document.getElementById('topbarDate');
if (topbarDateEl) {
    topbarDateEl.innerText = new Date().toLocaleDateString('en-GB', { 
        weekday: 'short', 
        day: 'numeric', 
        month: 'short', 
        year: 'numeric' 
    });
}

const ALERT_THRESHOLD_MS = 15 * 60 * 1000; 
let monthlyChartInstance = null;

// Authoritative Currency & Formatting Helpers
function formatCurrency(amount) {
    return '₹ ' + Number(amount || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}
window.formatCurrency = formatCurrency;

// Date & String Helpers
function getLocalISODate(dateObj = new Date()) {
    const d = (dateObj instanceof Date && !isNaN(dateObj)) ? dateObj : new Date();
    const yyyy = d.getFullYear();
    const mm = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${yyyy}-${mm}-${dd}`;
}
window.getLocalISODate = getLocalISODate;

// Authoritative Modal Helpers
function openModal(modalId) {
    const el = document.getElementById(modalId);
    if (el) {
        el.style.display = 'flex';
        el.setAttribute('aria-hidden', 'false');
    }
}
function closeModal(modalId) {
    if (modalId === 'printerSelectModal' && typeof closePrinterSelectModal === 'function') {
        closePrinterSelectModal(null);
        return;
    }
    const el = document.getElementById(modalId);
    if (el) {
        el.style.display = 'none';
        el.setAttribute('aria-hidden', 'true');
    }
}
window.openModal = openModal;
window.closeModal = closeModal;

// Global Backdrop Dismissal for Bottom Sheets & Modals (Tap outside to close non-locked modals)
const NON_DISMISSIBLE_MODAL_IDS = [
    'loginOverlay',
    'terminalLockOverlay',
    'firstLoginPinModal',
    'deviceRevokedOverlay',
    'deviceLockedOverlay',
    'subscriptionRevokedOverlay',
    'activationOverlay',
    'shopAuthModal',
    'cloudSyncOverlay',
    'devicePairingOverlay',
    'spotManagerOverrideModal',
    'staffProfileSelector',
    'adminForgotPinModal',
    'appUpdateInstallOverlay'
];
if (typeof window !== 'undefined') {
    window.NON_DISMISSIBLE_MODAL_IDS = NON_DISMISSIBLE_MODAL_IDS;
    window._unifiedModalBackdropGuardActive = true;
}
document.addEventListener('click', function(e) {
    if (e.target && e.target.classList && e.target.classList.contains('modal-overlay')) {
        if (!NON_DISMISSIBLE_MODAL_IDS.includes(e.target.id)) {
            closeModal(e.target.id);
        }
    }
});

// ============================================================
// 🔒 AUTHORITATIVE API TOKEN & TENANT AUTH INTERCEPTOR
// Transparently attaches Bearer token, x-auth-token, and x-shop-id / x-store-code
// to all outgoing /api/* and /.netlify/functions/api/* requests,
// and captures rolling renewed tokens from x-refreshed-token header.
// ============================================================
(function initGlobalApiInterceptor() {
    if (typeof window === 'undefined' || typeof window.fetch !== 'function') return;
    if (window._billnawFetchInterceptorInstalled) return;
    window._billnawFetchInterceptorInstalled = true;

    const originalFetch = window.fetch;
    function isDemoAuthActive() {
        return (typeof window !== 'undefined' && window.IS_DEMO_MODE === true) ||
            (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'demo');
    }
    function wipeClientAuthTokens(includeShopToken = false) {
        if (typeof window !== 'undefined') {
            window._menuAdminPinAuthorizedUntil = 0;
            window._voidOverrideAuthorizedUntil = 0;
        }
        if (typeof clearSignedStaffTokens === 'function') {
            clearSignedStaffTokens('all');
        }
        try {
            localStorage.removeItem('billnaw_staff_token');
            sessionStorage.removeItem('billnaw_staff_token');
            sessionStorage.removeItem('billnaw_elevated_staff_token');
            sessionStorage.removeItem('billnaw_admin_pin_auth_until');
            sessionStorage.removeItem('billnaw_void_override_token');
            sessionStorage.removeItem('billnaw_void_override_until');
            const stopSessHb = (typeof stopSessionHeartbeat === 'function')
                ? stopSessionHeartbeat
                : (typeof window !== 'undefined' && typeof window.stopSessionHeartbeat === 'function' ? window.stopSessionHeartbeat : null);
            if (stopSessHb) stopSessHb();
            const stopPresHb = (typeof stopStaffPresenceHeartbeat === 'function')
                ? stopStaffPresenceHeartbeat
                : (typeof window !== 'undefined' && typeof window.stopStaffPresenceHeartbeat === 'function' ? window.stopStaffPresenceHeartbeat : null);
            if (stopPresHb) stopPresHb({ skipOfflinePing: true });
            if (includeShopToken) {
                localStorage.removeItem('billnaw_auth_token');
                localStorage.removeItem('billnaw_auth_mode');
                localStorage.removeItem('billnaw_shop_session');
                sessionStorage.removeItem('billnaw_auth_token');
                sessionStorage.removeItem('billnaw_shop_session');
            }
        } catch (e) {}
    }
    function triggerDebouncedStaffLock() {
        const nowMs = Date.now();
        const lastLockAt = (typeof window !== 'undefined' && window._lastStaffLockAt) ? Number(window._lastStaffLockAt) : 0;
        if ((nowMs - lastLockAt) >= 2000 && typeof lockTerminal === 'function') {
            if (typeof window !== 'undefined') window._lastStaffLockAt = nowMs;
            lockTerminal(true);
        }
    }
    function triggerDebouncedShopAuthModal() {
        const nowMs = Date.now();
        const lastPromptAt = (typeof window !== 'undefined' && window._lastShopAuthPromptAt) ? Number(window._lastShopAuthPromptAt) : 0;
        if ((nowMs - lastPromptAt) >= 3000 && typeof openShopAuthModal === 'function') {
            if (typeof window !== 'undefined') window._lastShopAuthPromptAt = nowMs;
            openShopAuthModal(true);
        }
    }
    function isSameOriginApiUrl(url) {
        if (typeof url !== 'string' || (!url.includes('/api/') && !url.includes('/.netlify/functions/api/'))) {
            return false;
        }
        if (url.startsWith('/') && !url.startsWith('//')) return true;
        if (typeof window !== 'undefined' && window.location && window.location.origin && /^https?:/i.test(window.location.origin)) {
            try {
                return new URL(url, window.location.origin).origin === window.location.origin;
            } catch (e) {
                return false;
            }
        }
        return /^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?\//i.test(url);
    }

    window.fetch = async function billnawFetch(input, init = {}) {
        let url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        const isApiRequest = isSameOriginApiUrl(url);

        if (isApiRequest) {
            const token = localStorage.getItem('billnaw_auth_token') || sessionStorage.getItem('billnaw_auth_token');
            const storeCode = (typeof shopProfile !== 'undefined' && shopProfile?.storeCode) ||
                              localStorage.getItem('billnaw_store_code') ||
                              sessionStorage.getItem('billnaw_store_code') ||
                              '';

            // Clone or construct Headers
            let headers;
            if (init && init.headers instanceof Headers) {
                headers = new Headers(init.headers);
            } else if (init && Array.isArray(init.headers)) {
                headers = new Headers(init.headers);
            } else if (init && init.headers && typeof init.headers === 'object') {
                headers = new Headers(init.headers);
            } else {
                headers = new Headers();
            }

            // Attach Bearer Authorization / x-auth-token headers only when caller did not supply auth (prevents mixing stale + fresh tokens)
            const callerProvidedAuth = headers.has('Authorization') || headers.has('x-auth-token');
            if (token && !callerProvidedAuth) {
                headers.set('Authorization', `Bearer ${token}`);
                headers.set('x-auth-token', token);
            }

            // Attach tenant isolation headers if storeCode exists and not set
            if (storeCode) {
                if (!headers.has('x-shop-id')) headers.set('x-shop-id', storeCode);
                if (!headers.has('x-store-code')) headers.set('x-store-code', storeCode);
            }

            // Attach active staff role & signed staff session token headers for granular RBAC
            let usedElevatedStaffLane = false;
            try {
                const reqUrlStr = typeof input === 'string' ? input : (input?.url || '');
                const isStaffTokenBootstrapRoute = (
                    reqUrlStr.includes('/auth/staff-token') ||
                    reqUrlStr.includes('/auth/staff-first-login-pin') ||
                    reqUrlStr.includes('/auth/firebase-token') ||
                    reqUrlStr.includes('/auth/login') ||
                    reqUrlStr.includes('/auth/send-otp') ||
                    reqUrlStr.includes('/auth/verify-otp') ||
                    reqUrlStr.includes('/auth/otp') ||
                    reqUrlStr.includes('/auth/admin-forgot-pin') ||
                    reqUrlStr.includes('/auth/forgot-password') ||
                    reqUrlStr.includes('/auth/validate-device') ||
                    reqUrlStr.includes('/auth/register') ||
                    reqUrlStr.includes('/auth/signup') ||
                    reqUrlStr.includes('/auth/logout') ||
                    reqUrlStr.includes('/auth/session')
                );
                // On auth bootstrap routes, never wait on or attach stale/previous staff headers
                if (!isStaffTokenBootstrapRoute) {
                    let waitTurns = 0;
                    while (waitTurns < 5 && !headers.has('x-staff-token') && typeof window !== 'undefined' && window._staffTokenInFlightPromise) {
                        const currentBase = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
                            || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
                            || '';
                        if (currentBase) break;
                        const pendingPromise = window._staffTokenInFlightPromise;
                        await Promise.resolve(pendingPromise).catch(() => null);
                        waitTurns += 1;
                    }

                    const pinAuthUntil = Number((typeof window !== 'undefined' && window._menuAdminPinAuthorizedUntil) || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_admin_pin_auth_until')) || 0);
                    const isPinElevated = pinAuthUntil > Date.now();
                    const elevatedStaffToken = (isPinElevated && typeof sessionStorage !== 'undefined')
                        ? (sessionStorage.getItem('billnaw_elevated_staff_token') || '')
                        : '';
                    const voidAuthUntil = Number((typeof window !== 'undefined' && window._voidOverrideAuthorizedUntil) || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_void_override_until')) || 0);
                    const isVoidElevated = voidAuthUntil > Date.now();
                    const elevatedVoidToken = (isVoidElevated && typeof sessionStorage !== 'undefined')
                        ? (sessionStorage.getItem('billnaw_void_override_token') || '')
                        : '';
                    const baseStaffToken = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
                        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
                        || '';
                    const reqBodyStr = (init && typeof init.body === 'string') ? init.body : '';
                    let reqPathname = '';
                    try {
                        reqPathname = new URL(String(url || ''), 'http://localhost').pathname.toLowerCase();
                    } catch (_) {
                        reqPathname = String(url || '').split('?')[0].split('#')[0].toLowerCase();
                    }
                    let isMenuSyncPayload = false;
                    let isVoidSyncPayload = false;
                    if (/^\/(?:api\/|\.netlify\/functions\/api\/)?sync\/store-data\/?$/.test(reqPathname) && reqBodyStr && reqBodyStr.trim()[0] === '{') {
                        try {
                            const parsedBody = JSON.parse(reqBodyStr);
                            if (parsedBody && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
                                isMenuSyncPayload = Object.keys(parsedBody).some(k => (
                                    k === 'menu' || k === 'categories' || k === 'menuVersion' ||
                                    k === 'deletedMenu' || k === 'deletedMenuIds' || k === 'deletedMenuNames' ||
                                    k === 'replaceMenu'
                                ));
                                if (Array.isArray(parsedBody.history)) {
                                    isVoidSyncPayload = parsedBody.history.some(o => o && String(o.status || '').trim().toUpperCase() === 'VOID');
                                }
                            }
                        } catch (_) {}
                    }
                    const isMenuElevationEndpoint = Boolean(
                        /^\/(?:api\/|\.netlify\/functions\/api\/)?(?:menu|food-images|ai|generate-image|extract-menu)(?:\/|$)/.test(reqPathname) ||
                        /^\/(?:api\/|\.netlify\/functions\/api\/)?inventory\/(?:recipes|save-recipe|auto-fill)(?:\/|$)/.test(reqPathname) ||
                        isMenuSyncPayload
                    );
                    const isVoidElevation = Boolean(
                        /^\/(?:api\/|\.netlify\/functions\/api\/)?invoices\/void(?:\/|$)/.test(reqPathname) ||
                        isVoidSyncPayload
                    );
                    const applyMenuElevation = isPinElevated && isMenuElevationEndpoint && Boolean(elevatedStaffToken);
                    const applyVoidElevation = isVoidElevated && isVoidElevation && Boolean(elevatedVoidToken);
                    const activeStaffRaw = localStorage.getItem('billnaw_active_staff') || sessionStorage.getItem('billnaw_active_staff');
                    if (activeStaffRaw) {
                        const activeStaff = JSON.parse(activeStaffRaw);
                        const rawRole = String(activeStaff?.role || '').trim();
                        const lowerRole = rawRole.toLowerCase();
                        const isMenuRestrictedRole = (
                            lowerRole === 'floor server' || lowerRole === 'server' || lowerRole === 'waiter' ||
                            lowerRole === 'waiters' || lowerRole === 'floor_server' ||
                            lowerRole === 'kitchen chef' || lowerRole === 'chef' || lowerRole === 'kitchen'
                        );
                        if (rawRole && !headers.has('x-staff-role')) {
                            const effectiveRole = (applyMenuElevation && isMenuRestrictedRole) ? 'Cashier' : rawRole;
                            headers.set('x-staff-role', effectiveRole);
                        }
                        if (activeStaff && activeStaff.id && !headers.has('x-staff-id')) {
                            headers.set('x-staff-id', String(activeStaff.id));
                        }
                        if (!headers.has('x-staff-token')) {
                            if (applyVoidElevation && elevatedVoidToken) {
                                headers.set('x-staff-token', elevatedVoidToken);
                                usedElevatedStaffLane = true;
                            } else if (applyMenuElevation && isMenuRestrictedRole && elevatedStaffToken) {
                                headers.set('x-staff-token', elevatedStaffToken);
                                usedElevatedStaffLane = true;
                            } else if (baseStaffToken) {
                                headers.set('x-staff-token', baseStaffToken);
                            }
                        }
                    } else if (applyVoidElevation && elevatedVoidToken) {
                        if (!headers.has('x-staff-token')) {
                            headers.set('x-staff-token', elevatedVoidToken);
                            usedElevatedStaffLane = true;
                        }
                    } else if (applyMenuElevation && elevatedStaffToken) {
                        if (!headers.has('x-staff-role')) headers.set('x-staff-role', 'Cashier');
                        if (!headers.has('x-staff-token')) {
                            headers.set('x-staff-token', elevatedStaffToken);
                            usedElevatedStaffLane = true;
                        }
                    } else if (baseStaffToken && !headers.has('x-staff-token')) {
                        headers.set('x-staff-token', baseStaffToken);
                    }
                }
            } catch (e) {}

            const sentStaffToken = headers.get('x-staff-token') || null;
            const rawSentAuth = headers.get('Authorization') || headers.get('x-auth-token') || '';
            const sentAuthToken = rawSentAuth.replace(/^Bearer\s+/i, '').trim() || null;
            const modifiedInit = { ...init, headers };

            try {
                let response = await originalFetch(input, modifiedInit);

                // Automatically capture rolling refreshed shop & staff tokens from server
                // Guard against cross-account / post-logout race by verifying current stored token matches the outgoing header token!
                const refreshedToken = response.headers ? response.headers.get('x-refreshed-token') : null;
                if (refreshedToken && refreshedToken.length > 20) {
                    try {
                        const currentTok = localStorage.getItem('billnaw_auth_token') || sessionStorage.getItem('billnaw_auth_token');
                        if (currentTok && sentAuthToken && currentTok === sentAuthToken) {
                            localStorage.setItem('billnaw_auth_token', refreshedToken);
                            try {
                                if (typeof sessionStorage !== 'undefined') {
                                    sessionStorage.setItem('billnaw_auth_token', refreshedToken);
                                }
                            } catch (_) {}
                            const rawSess = localStorage.getItem('billnaw_shop_session');
                            if (rawSess) {
                                try {
                                    const parsedSess = JSON.parse(rawSess);
                                    if (parsedSess && typeof parsedSess === 'object' && (!parsedSess.token || parsedSess.token === sentAuthToken)) {
                                        parsedSess.token = refreshedToken;
                                        localStorage.setItem('billnaw_shop_session', JSON.stringify(parsedSess));
                                    }
                                } catch (_) {}
                            }
                        }
                    } catch (e) {}
                }
                const refreshedStaffToken = response.headers ? response.headers.get('x-refreshed-staff-token') : null;
                if (refreshedStaffToken && refreshedStaffToken.length > 20 && !usedElevatedStaffLane) {
                    try {
                        const currentStaffTok = localStorage.getItem('billnaw_staff_token');
                        if (currentStaffTok && sentStaffToken && currentStaffTok === sentStaffToken) {
                            localStorage.setItem('billnaw_staff_token', refreshedStaffToken);
                            try {
                                if (typeof sessionStorage !== 'undefined') {
                                    sessionStorage.setItem('billnaw_staff_token', refreshedStaffToken);
                                }
                            } catch (_) {}
                            localStorage.setItem('billnaw_pin_verified_at', String(Date.now()));
                        }
                    } catch (e) {}
                }

                // Distinguish staff PIN token expiry (lock PIN pad only) from shop JWT expiry (shop re-login)
                // Debounce bursts and ignore non-sync / demo / optional endpoint 401s so UI never enters a logout loop
                if (response.status === 401) {
                    const isStaffTokenRejected = response.headers && response.headers.get('x-staff-token-invalid') === '1';
                    const urlStr = typeof input === 'string' ? input : (input?.url || '');
                    let respPathname = '';
                    try {
                        respPathname = new URL(String(urlStr || ''), 'http://localhost').pathname.toLowerCase();
                    } catch (_) {
                        respPathname = String(urlStr || '').split('?')[0].split('#')[0].toLowerCase();
                    }
                    const isDemoMode = isDemoAuthActive();
                    const isCoreSyncRoute = respPathname.includes('/sync/store-data') || respPathname.includes('/api/sync/');
                    const isSessionAuthRoute = isCoreSyncRoute ||
                        /\/(?:devices|sessions)\/sync\/?$/.test(respPathname) ||
                        /\/staff-sessions\/presence\/?$/.test(respPathname);
                    const reqMethod = (init && init.method) || (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
                    const isMutationMethod = String(reqMethod || 'GET').trim().toUpperCase() !== 'GET';

                    if (!isDemoMode && (isSessionAuthRoute || isMutationMethod)) {
                        if (isStaffTokenRejected) {
                            if (usedElevatedStaffLane) {
                                if (typeof clearSignedStaffTokens === 'function') {
                                    clearSignedStaffTokens('elevated');
                                } else {
                                    try {
                                        sessionStorage.removeItem('billnaw_elevated_staff_token');
                                        sessionStorage.removeItem('billnaw_admin_pin_auth_until');
                                        sessionStorage.removeItem('billnaw_void_override_token');
                                        sessionStorage.removeItem('billnaw_void_override_until');
                                    } catch (_) {}
                                }
                            } else {
                                const currentStaffTok = localStorage.getItem('billnaw_staff_token') || sessionStorage.getItem('billnaw_staff_token') || '';
                                const shouldLockStaff = sentStaffToken ? currentStaffTok === sentStaffToken : !currentStaffTok;
                                if (shouldLockStaff) {
                                    wipeClientAuthTokens(false);
                                    triggerDebouncedStaffLock();
                                }
                            }
                        } else if (sentAuthToken && isSessionAuthRoute) {
                            const currentAuthTok = localStorage.getItem('billnaw_auth_token') || sessionStorage.getItem('billnaw_auth_token') || '';
                            if (currentAuthTok && currentAuthTok === sentAuthToken) {
                                wipeClientAuthTokens(true);
                                triggerDebouncedShopAuthModal();
                            }
                        }
                    }
                }

                return response;
            } catch (err) {
                throw err;
            }
        }

        return originalFetch(input, init);
    };
})();

function getLocalISOMonth(dateObj = new Date()) {
    const yyyy = dateObj.getFullYear();
    const mm = String(dateObj.getMonth() + 1).padStart(2, '0');
    return `${yyyy}-${mm}`;
}
window.getLocalISOMonth = getLocalISOMonth;

function hashString(str) {
    let hash = 0;
    for (let i = 0; i < str.length; i++) {
        let char = str.charCodeAt(i);
        hash = ((hash << 5) - hash) + char;
        hash = hash & hash;
    }
    return hash.toString(16);
}
window.hashString = hashString;

// ⚡ Lazy Script Loader for On-Demand CDNs (Chart.js, PDF.js, etc.)
const _loadedLazyScripts = new Map();
function loadLazyScript(src) {
    if (!src) return Promise.reject(new Error('Script source is required'));
    if (_loadedLazyScripts.has(src)) return _loadedLazyScripts.get(src);
    const existing = document.querySelector(`script[src="${src}"]`);
    if (existing) {
        const p = Promise.resolve();
        _loadedLazyScripts.set(src, p);
        return p;
    }
    const promise = new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = src;
        script.async = true;
        script.onload = () => resolve();
        script.onerror = (err) => {
            _loadedLazyScripts.delete(src);
            reject(err);
        };
        document.head.appendChild(script);
    });
    _loadedLazyScripts.set(src, promise);
    return promise;
}
window.loadLazyScript = loadLazyScript;

function escapeHtml(str) {
    if (str === null || str === undefined) return '';
    return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
}
window.escapeHtml = escapeHtml;

// ============================================================================
// 🛡️ MUTUALLY-EXCLUSIVE AUTH / PIN / SYNC OVERLAY STATE MACHINE
// Eliminates z-index fighting and simultaneous overlay flickering across login,
// cloud sync, staff profile selector, terminal PIN lock, pairing & v3 updates.
// ============================================================================
const AUTH_OVERLAY_IDS = [
    'shopAuthModal',
    'cloudSyncOverlay',
    'staffProfileSelector',
    'loginOverlay',
    'staffSwitchModal',
    'spotManagerOverrideModal',
    'firstLoginPinModal',
    'adminForgotPinModal',
    'devicePairingOverlay',
    'deviceRevokedOverlay',
    'deviceLockedOverlay',
    'subscriptionRevokedOverlay',
    'appUpdateInstallOverlay'
];

const AUTH_OVERLAY_ZINDEX = {
    staffProfileSelector: '1000001',
    loginOverlay: '1000005',
    staffSwitchModal: '1000015',
    firstLoginPinModal: '1000018',
    adminForgotPinModal: '1000022',
    devicePairingOverlay: '1000025',
    shopAuthModal: '1000030',
    spotManagerOverrideModal: '1000035',
    deviceRevokedOverlay: '1000038',
    cloudSyncOverlay: '1000040',
    deviceLockedOverlay: '1000042',
    subscriptionRevokedOverlay: '1000043',
    appUpdateInstallOverlay: '1000050'
};

function getActiveAuthOverlay() {
    if (typeof document === 'undefined') return null;
    for (const id of AUTH_OVERLAY_IDS) {
        const el = document.getElementById(id);
        if (el && el.style.display && el.style.display !== 'none') {
            return id;
        }
    }
    return null;
}

function setActiveAuthOverlay(activeId) {
    if (typeof document === 'undefined') return;
    AUTH_OVERLAY_IDS.forEach(id => {
        const el = document.getElementById(id);
        if (!el) return;
        if (id === activeId) {
            if (AUTH_OVERLAY_ZINDEX[id]) {
                el.style.zIndex = AUTH_OVERLAY_ZINDEX[id];
            }
            el.style.display = 'flex';
        } else {
            el.style.display = 'none';
        }
    });
}
window.AUTH_OVERLAY_IDS = AUTH_OVERLAY_IDS;
window.AUTH_OVERLAY_ZINDEX = AUTH_OVERLAY_ZINDEX;
window.getActiveAuthOverlay = getActiveAuthOverlay;
window.setActiveAuthOverlay = setActiveAuthOverlay;

function openMoreHub() {
    const modal = document.getElementById('moreHubModal');
    if (modal) {
        // Fail-closed: hide cards when unauthenticated or not permitted for active staff role
        const activeStaffObj = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
        const cards = modal.querySelectorAll('.more-hub-card');
        cards.forEach(card => {
            if (!activeStaffObj || !activeStaffObj.role) {
                card.style.display = 'none';
                return;
            }
            const oc = card.getAttribute('onclick') || '';
            const m = oc.match(/switchTab\(['"]([a-zA-Z0-9_-]+)['"]\)/);
            if (m && m[1] && typeof canStaffAccessTab === 'function') {
                const targetTab = m[1];
                const allowed = targetTab === 'settings' ? true : canStaffAccessTab(activeStaffObj, targetTab);
                card.style.display = allowed ? 'flex' : 'none';
            }
        });
        modal.style.display = 'flex';
    }
}
window.openMoreHub = openMoreHub;

function closeMoreHub() {
    const modal = document.getElementById('moreHubModal');
    if (modal) modal.style.display = 'none';
}
window.closeMoreHub = closeMoreHub;

// Global Terminal State
const defaultPinHash = "";
let shopProfile = { 
    name: "billnaw", 
    address: "", 
    phone: "",
    ownerPhone: "",
    fssai: "", 
    gstin: "", 
    tableCount: 5,
    floors: ["Ground Floor", "1st Floor", "Outdoor"],
    activeFloor: "Ground Floor",
    tableNamingPrefix: "Table ",
    customTableNames: {}, 
    logo: "", 
    adminPinHash: "", 
    startInvoiceNo: 1001, 
    openAiKey: "", 
    upiId: "", 
    showQr: false,
    qrMode: "dynamic",
    gstMode: "inclusive",
    defaultGstRate: 5,
    discountsEnabled: true,
    maxDiscountPercent: 50,
    maxDiscountFixed: 1000,
    discountPercentPresets: [5, 10, 15, 20, 25],
    discountFixedPresets: [20, 50, 100, 200],
    autoTierDiscounts: true,
    tierDiscountRates: {
        Platinum: 15,
        Gold: 10,
        Silver: 5,
        Bronze: 0
    }
};
window.shopProfile = shopProfile;

// Immediate synchronous profile & tenant hydration from localStorage to prevent refresh flicker
try {
    const rawLocalProfile = localStorage.getItem('billnaw_store_profile');
    if (rawLocalProfile) {
        const parsed = JSON.parse(rawLocalProfile);
        if (parsed && typeof parsed === 'object') {
            shopProfile = { ...shopProfile, ...parsed };
        }
    }
    const sessionRaw = localStorage.getItem('billnaw_shop_session');
    if (sessionRaw) {
        const session = JSON.parse(sessionRaw);
        if (session && session.shop) {
            if (session.shop.name && session.shop.name !== 'billnaw' && session.shop.name !== 'My Cafe') {
                shopProfile.name = session.shop.name;
            }
            if (session.shop.profile && typeof session.shop.profile === 'object') {
                const sp = session.shop.profile;
                if (sp.name && sp.name !== 'billnaw' && sp.name !== 'My Cafe') shopProfile.name = sp.name;
                if (sp.logo && !shopProfile.logo) shopProfile.logo = sp.logo;
                if (sp.address && !shopProfile.address) shopProfile.address = sp.address;
                if (sp.phone && !shopProfile.phone) shopProfile.phone = sp.phone;
            }
            if (session.shop.logo && !shopProfile.logo) {
                shopProfile.logo = session.shop.logo;
            }
            if (session.shop.address && !shopProfile.address) {
                shopProfile.address = session.shop.address;
            }
            if (session.shop.phone && !shopProfile.phone) {
                shopProfile.phone = session.shop.phone;
            }
        }
        if (session && session.storeCode) {
            shopProfile.storeCode = session.storeCode;
            myClientID = session.storeCode;
            window.myClientID = myClientID;
        }
    }
    const savedName = localStorage.getItem('billnaw_shop_name');
    if (savedName && savedName !== 'billnaw' && savedName !== 'My Cafe') {
        shopProfile.name = savedName;
    }
    const savedLogo = localStorage.getItem('billnaw_shop_logo');
    if (savedLogo && !shopProfile.logo) {
        shopProfile.logo = savedLogo;
    }
    const savedPhone = localStorage.getItem('billnaw_shop_phone') || localStorage.getItem('billnaw_auth_phone');
    if (savedPhone && !shopProfile.phone) {
        shopProfile.phone = savedPhone;
        shopProfile.ownerPhone = savedPhone;
    }
    const savedAddr = localStorage.getItem('billnaw_shop_address');
    if (savedAddr && !shopProfile.address) {
        shopProfile.address = savedAddr;
    }
    window.shopProfile = shopProfile;
} catch(e) {}

function getTableName(tableId) {
    if (!tableId && tableId !== 0) return 'Table 1';
    const id = parseInt(tableId, 10) || tableId;
    if (shopProfile.customTableNames && shopProfile.customTableNames[id]) {
        return String(shopProfile.customTableNames[id]).trim();
    }
    const prefix = shopProfile.tableNamingPrefix !== undefined ? shopProfile.tableNamingPrefix : 'Table ';
    if (!prefix) return `Table ${id}`;
    if (prefix === 'T') return `T-${id}`;
    if (prefix.endsWith(' ') || prefix.endsWith('-')) return `${prefix}${id}`;
    return `${prefix} ${id}`;
}
window.getTableName = getTableName;

let menuItems = [];
let orderHistory = [];
let dailyExpenses = [];
let tablesInfo = {};
let menuCategories = ["All", "Snacks", "Beverages", "Main Course"];
let customersList = [];
let selectedCustomerForOrder = null;
let viewingHistoryCustomerId = null;
let staffList = [];
let currentStaff = { id: 1, name: "Admin", role: "Admin" };
let selectedLoginStaffId = 1;
let firestoreUnsubscribe = null;
let lastCloudSyncTime = null;

let myClientID = localStorage.getItem('billnaw_store_code') || localStorage.getItem('cafeLicenseKey') || null;
let currentRole = null;
let activeTable = 1;
let activeCategory = "All";
let editingMenuItemId = null;
let editingExpenseId = null;
let syncQueue = [];
let currentItemImageBase64 = "";
let deferredPrompt = null;

// Expose globals for cross-module compatibility with bidirectional lexical-window synchronization
try {
    Object.defineProperty(window, 'menuItems', {
        configurable: true,
        enumerable: true,
        get() {
            return menuItems;
        },
        set(val) {
            menuItems = Array.isArray(val) ? val : [];
        }
    });
} catch (e) {
    window.menuItems = menuItems;
}
window.orderHistory = orderHistory;
window.dailyExpenses = dailyExpenses;
window.tablesInfo = tablesInfo;
window.menuCategories = menuCategories;
window.customersList = customersList;
try {
    Object.defineProperty(window, 'staffList', {
        configurable: true,
        enumerable: true,
        get() { return staffList; },
        set(val) { staffList = Array.isArray(val) ? val : []; }
    });
} catch (e) {
    window.staffList = staffList;
}
try {
    Object.defineProperty(window, 'currentStaff', {
        configurable: true,
        enumerable: true,
        get() { return currentStaff; },
        set(val) { currentStaff = val; }
    });
} catch (e) {
    window.currentStaff = currentStaff;
}
window.myClientID = myClientID;

// Toast Notifications (Polymorphic: info, success, warning, error - Deduplicated Single-Instance)
let activeToastTimeout = null;
let lastToastMessage = '';
let lastToastTime = 0;

function showToast(message, type = 'info') {
    if (!message) return;
    const now = Date.now();
    // Throttle identical rapid clicks
    if (message === lastToastMessage && now - lastToastTime < 350) return;
    lastToastMessage = message;
    lastToastTime = now;

    let container = document.getElementById('toast-container');
    if (!container) {
        container = document.createElement('div');
        container.id = 'toast-container';
        document.body.appendChild(container);
    }

    // Deduplicate: remove/replace currently visible toast immediately so only 1 appears
    container.innerHTML = '';
    if (activeToastTimeout) {
        clearTimeout(activeToastTimeout);
        activeToastTimeout = null;
    }

    const toast = document.createElement('div');
    const safeType = type || 'info';
    toast.className = `toast toast-${safeType}`;
    toast.innerText = message;
    container.appendChild(toast);

    activeToastTimeout = setTimeout(() => {
        toast.style.opacity = '0';
        toast.style.transform = 'translateY(-10px)';
        toast.style.transition = 'all 0.25s ease';
        setTimeout(() => toast.remove(), 250);
    }, 2500);
}
window.showToast = showToast;

// 🖼️ GOURMET CULINARY FOOD PHOTO & MULTI-VARIATION ASSET ENGINE
const CULINARY_PHOTO_MAP = [
    // 1. Samosa & Crispy Snacks
    {
        keys: ['samosa', 'singara', 'samosha', 'aloo samosa', 'samosa chaat', 'samosachaat', 'punjabi samosa', 'patti samosa', 'keema samosa'],
        url: 'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1601050690117-94f5f6fa8bd7?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1601050690123-e18712a206a4?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1601050690105-021d7b1d9bf5?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥟',
        theme: 'snack',
        grad: ['#6B3811', '#3D1C06'],
        badge: 'CRISPY'
    },
    // 2. Tea, Chai & Hot Beverages
    {
        keys: ['tea', 'chai', 'masala chai', 'ginger tea', 'cutting chai', 'hot tea', 'kulhad chai', 'kadak chai', 'green tea', 'elaichi chai', 'adrak chai', 'lemon tea', 'black tea'],
        url: 'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1544787219-7f47ccb76574?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1561336313-0bd5e0b27ec8?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1597481499750-3e6b22637e12?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '☕',
        theme: 'hot_bev',
        grad: ['#4E2F1D', '#2B160C'],
        badge: 'AROMATIC'
    },
    // 3. Chicken Curry & Non-Veg Gravies
    {
        keys: ['chicken curry', 'butter chicken', 'chicken masala', 'murgh kari', 'chicken handi', 'kadai chicken', 'mutton curry', 'chicken korma', 'chicken tikka masala', 'chicken gravy', 'rogan josh', 'chicken', 'mutton', 'fish curry'],
        url: 'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1610057099443-fde8c4d50f91?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1565557623262-b51c2513a641?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍗',
        theme: 'curry',
        grad: ['#691B14', '#390A06'],
        badge: 'GOURMET'
    },
    // 4. Masala Coke, Cola & Fizzy Refreshers
    {
        keys: ['masala coke', 'masala cola', 'spiced coke', 'spiced cola', 'coke', 'coca cola', 'cola', 'pepsi', 'thums up', 'lemon coke', 'diet coke', 'cold drink', 'fizz', 'soda'],
        url: 'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1551024709-8f23befc6f87?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1581009146145-b5ef050c2e1e?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1629203851122-3726ecdf080e?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥤',
        theme: 'cold_bev',
        grad: ['#1A0F0A', '#381C10'],
        badge: 'CHILLED'
    },
    // 5. Biryani & Royal Rice
    {
        keys: ['biryani', 'chicken biryani', 'mutton biryani', 'veg biryani', 'hyderabadi biryani', 'dum biryani', 'pulao', 'jeera rice', 'fried rice', 'egg biryani', 'paneer biryani'],
        url: 'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1589302168068-964664d93dc0?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1633945274405-b6c8069047b0?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1596797038530-2c107229654b?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍛',
        theme: 'curry',
        grad: ['#6B4412', '#3B2205'],
        badge: 'ROYAL'
    },
    // 6. Paneer & Veg Main Courses
    {
        keys: ['paneer', 'paneer butter masala', 'paneer tikka', 'shahi paneer', 'kadai paneer', 'matar paneer', 'palak paneer', 'paneer makhani', 'paneer lababdar', 'paneer pasanda', 'veg kadai'],
        url: 'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1631452180519-c014fe946bc7?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🧀',
        theme: 'curry',
        grad: ['#6E3314', '#381706'],
        badge: 'SAVORY'
    },
    // 7. Cold Coffee, Frappes & Shakes
    {
        keys: ['cold coffee', 'iced coffee', 'frappe', 'iced latte', 'cold brew', 'ice coffee', 'mocha frappe', 'shake', 'milkshake', 'chocolate shake', 'oreo shake', 'vanilla shake', 'strawberry shake'],
        url: 'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1461023058943-07fcbe16d735?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1572442388796-11668a67e53d?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1541658016709-82535e94bc69?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🧋',
        theme: 'cold_bev',
        grad: ['#3D2519', '#1C0E07'],
        badge: 'FROTHY'
    },
    // 8. Hot Coffee, Cappuccino & Espresso
    {
        keys: ['coffee', 'cappuccino', 'espresso', 'latte', 'hot coffee', 'americano', 'filter coffee', 'mocha', 'flat white', 'macchiato', 'hot chocolate', 'hot cocoa'],
        url: 'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1509042239860-f550ce710b93?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1495474472287-4d71bcdd2085?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1511920170033-f8396924c348?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '☕',
        theme: 'hot_bev',
        grad: ['#422415', '#241006'],
        badge: 'BARISTA'
    },
    // 9. Burgers
    {
        keys: ['burger', 'veg burger', 'chicken burger', 'cheese burger', 'crispy burger', 'aloo tikki burger', 'paneer burger', 'slider'],
        url: 'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1550547660-d9450f859349?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1586190848861-99aa4a171e90?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1571091718767-18b5b1457add?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍔',
        theme: 'fastfood',
        grad: ['#5E2C0F', '#331404'],
        badge: 'JUICY'
    },
    // 10. Pizza
    {
        keys: ['pizza', 'margherita', 'margherita pizza', 'paneer pizza', 'cheese pizza', 'farmhouse pizza', 'pepperoni', 'veg pizza', 'bbq pizza'],
        url: 'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1565299624946-b28f40a0ae38?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1604382354936-07c5d9983bd3?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1574071318508-1cdbab80d002?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍕',
        theme: 'fastfood',
        grad: ['#6B1F0F', '#380B02'],
        badge: 'WOODFIRED'
    },
    // 11. French Fries & Finger Snacks
    {
        keys: ['fries', 'french fries', 'peri peri fries', 'potato wedges', 'nuggets', 'cheese balls', 'finger chips', 'crispy corn', 'potatoes', 'nachos', 'loaded nachos'],
        url: 'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1585109649139-366815a0d713?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1630384060421-cb20d0e0649d?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1541592106381-b31e9677c0e5?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍟',
        theme: 'snack',
        grad: ['#69440D', '#3B2404'],
        badge: 'CRISPY'
    },
    // 12. Sandwiches & Toasts
    {
        keys: ['sandwich', 'grilled sandwich', 'club sandwich', 'cheese sandwich', 'veg sandwich', 'paneer sandwich', 'toast', 'garlic bread', 'panini'],
        url: 'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1554433607-66b5efe9d304?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1525351484163-7529414344d8?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1619096252214-ef06c45683e3?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥪',
        theme: 'snack',
        grad: ['#5E3612', '#331C06'],
        badge: 'TOASTED'
    },
    // 13. Momos & Dim Sums
    {
        keys: ['momo', 'momos', 'steamed momos', 'fried momos', 'veg momos', 'chicken momos', 'dim sum', 'dumpling', 'kurkure momos', 'wonton'],
        url: 'https://images.unsplash.com/photo-1625220194771-7ebdea0b70b9?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1625220194771-7ebdea0b70b9?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1534422298391-e4f8c172dddb?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1541696432-82c6da8ce7bf?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1496116218417-1a781b1c416c?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥟',
        theme: 'snack',
        grad: ['#5A2D16', '#2E1408'],
        badge: 'STEAMED'
    },
    // 14. South Indian (Dosa, Idli, Vada, Sambar)
    {
        keys: ['dosa', 'masala dosa', 'plain dosa', 'ghee roast', 'paper dosa', 'paneer dosa', 'idli', 'vada', 'medu vada', 'sambar', 'uttapam', 'appam'],
        url: 'https://images.unsplash.com/photo-1668236543090-82eba5ee5976?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1668236543090-82eba5ee5976?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1630383249896-424e482df921?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1610192244261-3f33de3f55e4?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥞',
        theme: 'snack',
        grad: ['#634114', '#382206'],
        badge: 'AUTHENTIC'
    },
    // 15. Lassi, Smoothies & Yogurt Drinks
    {
        keys: ['lassi', 'mango lassi', 'sweet lassi', 'rose lassi', 'smoothie', 'chaas', 'buttermilk', 'mattha'],
        url: 'https://images.unsplash.com/photo-1527661591475-527312dd65f5?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1527661591475-527312dd65f5?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1553530666-ba11a7da3888?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1570696516188-ade861b84a49?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1556881286-fc6915169721?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🧋',
        theme: 'cold_bev',
        grad: ['#5C3612', '#301A06'],
        badge: 'CREAMY'
    },
    // 16. Dal, Curries & Gravies
    {
        keys: ['dal', 'dal makhani', 'dal tadka', 'yellow dal', 'dal fry', 'chole', 'rajma', 'curry', 'chana masala', 'sambhar'],
        url: 'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1585937421612-70a008356fbe?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1565557623262-b51c2513a641?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1603894584373-5ac82b2ae398?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍲',
        theme: 'curry',
        grad: ['#692E11', '#381605'],
        badge: 'SIMMERED'
    },
    // 17. Noodles, Pasta & Indo-Chinese
    {
        keys: ['noodles', 'hakka noodles', 'chowmein', 'veg noodles', 'schezwan noodles', 'pasta', 'manchurian', 'chilli chicken', 'chilli paneer', 'pasta alfredo', 'red sauce pasta', 'chinese'],
        url: 'https://images.unsplash.com/photo-1585032226651-759b368d7246?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1585032226651-759b368d7246?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1612927601601-6638404737ce?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1603133872878-684f208fb84b?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1551183053-bf91a1d81141?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍜',
        theme: 'curry',
        grad: ['#5C2510', '#301105'],
        badge: 'WOK-TOSSED'
    },
    // 18. Rolls & Wraps
    {
        keys: ['roll', 'kathi roll', 'egg roll', 'paneer roll', 'chicken roll', 'wrap', 'frankie', 'shawarma', 'spring roll'],
        url: 'https://images.unsplash.com/photo-1626777552726-4a6b54c97e46?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1626777552726-4a6b54c97e46?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1565299585323-38d6b0865b47?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1628840042765-356cda07504e?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1529042410759-befb1204b468?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🌯',
        theme: 'snack',
        grad: ['#593414', '#2E1906'],
        badge: 'FLAKY'
    },
    // 19. Desserts & Cakes
    {
        keys: ['pastry', 'cake', 'chocolate cake', 'brownie', 'ice cream', 'sundae', 'cheesecake', 'waffle', 'pancake', 'muffin', 'dessert', 'lava cake'],
        url: 'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1578985545062-69928b1d9587?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1563805042-7684c019e1cb?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1509440159596-0249088772ff?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍰',
        theme: 'dessert',
        grad: ['#4A152D', '#240715'],
        badge: 'SWEET'
    },
    // 20. Indian Sweets (Gulab Jamun, Halwa, Kheer)
    {
        keys: ['gulab jamun', 'rasgulla', 'kheer', 'halwa', 'gajar halwa', 'jalebi', 'sweet', 'mithai', 'rasmalai', 'kaju katli'],
        url: 'https://images.unsplash.com/photo-1605197584547-c93de1a00564?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1605197584547-c93de1a00564?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1599785209707-a456fc1337bb?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1541544741938-0af808871cc0?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍯',
        theme: 'dessert',
        grad: ['#542512', '#2B1106'],
        badge: 'TRADITIONAL'
    },
    // 21. Mocktails, Coolers & Juices
    {
        keys: ['mojito', 'virgin mojito', 'mocktail', 'lemonade', 'fresh lime soda', 'nimbu pani', 'juice', 'orange juice', 'watermelon juice', 'cooler', 'iced tea'],
        url: 'https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1513558161293-cdaf765ed2fd?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1536935338788-846bb9981813?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1556881286-fc6915169721?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1497534446932-c925b458314e?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍹',
        theme: 'cold_bev',
        grad: ['#0F382E', '#061C16'],
        badge: 'REFRESHING'
    },
    // 22. Soups
    {
        keys: ['soup', 'tomato soup', 'sweet corn soup', 'hot and sour soup', 'manchow soup', 'chicken soup', 'clear soup', 'mushroom soup'],
        url: 'https://images.unsplash.com/photo-1547592166-23ac45744acd?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1547592166-23ac45744acd?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1603105037880-880cd4edfb0d?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1541832676-9b763b0239ab?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1578873375972-04b36021f1e9?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥣',
        theme: 'curry',
        grad: ['#5E2B12', '#301305'],
        badge: 'WARMING'
    },
    // 23. Indian Breads & Tandoor
    {
        keys: ['naan', 'butter naan', 'garlic naan', 'roti', 'tandoori roti', 'paratha', 'aloo paratha', 'laccha paratha', 'kulcha', 'bhature', 'puri', 'poori'],
        url: 'https://images.unsplash.com/photo-1506084868230-bb9d95c24759?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1506084868230-bb9d95c24759?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1565557623262-b51c2513a641?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1589301760014-d929f3979dbc?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1631452180519-c014fe946bc7?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🫓',
        theme: 'curry',
        grad: ['#5A3311', '#2C1705'],
        badge: 'TANDOORI'
    },
    // 24. Street Food & Chaat
    {
        keys: ['pav bhaji', 'vada pav', 'pani puri', 'golgappe', 'bhel puri', 'sev puri', 'dahi puri', 'chaat', 'kachori', 'chole bhature'],
        url: 'https://images.unsplash.com/photo-1606491956689-2ea866880c84?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1606491956689-2ea866880c84?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1601050690117-94f5f6fa8bd7?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1601050690123-e18712a206a4?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥘',
        theme: 'snack',
        grad: ['#693010', '#361504'],
        badge: 'STREET'
    },
    // 25. Breakfast & Eggs
    {
        keys: ['egg', 'omelette', 'omelet', 'egg bhurji', 'boiled egg', 'scrambled egg', 'french toast', 'egg roll', 'breakfast'],
        url: 'https://images.unsplash.com/photo-1525351484163-7529414344d8?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1525351484163-7529414344d8?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1586190848861-99aa4a171e90?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1550547660-d9450f859349?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1509440159596-0249088772ff?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🍳',
        theme: 'snack',
        grad: ['#634510', '#332104'],
        badge: 'FRESH'
    },
    // 26. Salads & Bowls
    {
        keys: ['salad', 'caesar salad', 'green salad', 'sprout salad', 'greek salad', 'fruit salad', 'bowl', 'healthy'],
        url: 'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=600&auto=format&fit=crop&q=80',
        urls: [
            'https://images.unsplash.com/photo-1512621776951-a57141f2eefd?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1540420773420-3366772f4999?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=600&auto=format&fit=crop&q=80',
            'https://images.unsplash.com/photo-1505576399279-565b52d4ac71?w=600&auto=format&fit=crop&q=80'
        ],
        icon: '🥗',
        theme: 'curry',
        grad: ['#1C3D1B', '#0B1C0A'],
        badge: 'ORGANIC'
    }
];
window.CULINARY_PHOTO_MAP = CULINARY_PHOTO_MAP;

function getCuratedFoodPhoto(name, category = '', variationIndex = 0, allowCategoryFallback = true) {
    if (!name && !category) return null;
    const cleanName = String(name || '').toLowerCase().trim();
    const cleanCat = String(category || '').toLowerCase().trim();
    const vIdx = Math.max(0, parseInt(variationIndex, 10) || 0);

    // 1. Exact full-name match against any keyword in CULINARY_PHOTO_MAP
    if (cleanName) {
        for (const entry of CULINARY_PHOTO_MAP) {
            for (const k of entry.keys) {
                if (cleanName === k) {
                    if (entry.urls && entry.urls.length > 0) {
                        return entry.urls[vIdx % entry.urls.length];
                    }
                    return entry.url;
                }
            }
        }
    }

    // 2. High-precision scored keyword match:
    if (cleanName) {
        let bestEntry = null;
        let highestScore = 0;

        for (const entry of CULINARY_PHOTO_MAP) {
            let entryScore = 0;
            for (const k of entry.keys) {
                const escapedK = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const wordBoundaryRegex = new RegExp('(?:^|\\s|_|-|\\/)' + escapedK + '(?:$|\\s|_|-|\\/)', 'i');
                if (wordBoundaryRegex.test(cleanName)) {
                    const matchScore = k.length * 10;
                    if (matchScore > entryScore) {
                        entryScore = matchScore;
                    }
                }
            }

            if (entryScore > 0) {
                if (cleanCat && (
                    (entry.theme && cleanCat.includes(entry.theme)) ||
                    (entry.badge && cleanCat.includes(entry.badge.toLowerCase())) ||
                    entry.keys.some(k => cleanCat.includes(k) || k.includes(cleanCat))
                )) {
                    entryScore += 50;
                }

                if (entryScore > highestScore) {
                    highestScore = entryScore;
                    bestEntry = entry;
                }
            }
        }

        if (bestEntry) {
            if (bestEntry.urls && bestEntry.urls.length > 0) {
                return bestEntry.urls[vIdx % bestEntry.urls.length];
            }
            return bestEntry.url;
        }
    }

    // 3. Category-level intelligent fallback with multi-variation image pools
    if (allowCategoryFallback) {
        if (cleanCat.includes('beverage') || cleanCat.includes('drink') || cleanCat.includes('tea') || cleanCat.includes('coffee') || cleanCat.includes('juice')) {
            const bevList = [
                'https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1517701550927-30cf4ba1dba5?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1514432324607-a09d9b4aefdd?w=600&auto=format&fit=crop&q=80'
            ];
            return bevList[vIdx % bevList.length];
        }
        if (cleanCat.includes('snack') || cleanCat.includes('starter') || cleanCat.includes('appetizer') || cleanCat.includes('quick bite')) {
            const snackList = [
                'https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1625220194771-7ebdea0b70b9?w=600&auto=format&fit=crop&q=80'
            ];
            return snackList[vIdx % snackList.length];
        }
        if (cleanCat.includes('main') || cleanCat.includes('curry') || cleanCat.includes('course') || cleanCat.includes('meal') || cleanCat.includes('rice') || cleanCat.includes('biryani')) {
            const mainList = [
                'https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1563379091339-03b21ab4a4f8?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1567188040759-fb8a883dc6d8?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1546833999-b9f581a1996d?w=600&auto=format&fit=crop&q=80'
            ];
            return mainList[vIdx % mainList.length];
        }
        if (cleanCat.includes('dessert') || cleanCat.includes('sweet') || cleanCat.includes('cake') || cleanCat.includes('ice cream') || cleanCat.includes('bakery')) {
            const sweetList = [
                'https://images.unsplash.com/photo-1606313564200-e75d5e30476c?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1605197584547-c93de1a00564?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1578985545062-69928b1d9587?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1563805042-7684c019e1cb?w=600&auto=format&fit=crop&q=80'
            ];
            return sweetList[vIdx % sweetList.length];
        }
        if (cleanCat.includes('fast') || cleanCat.includes('burger') || cleanCat.includes('pizza') || cleanCat.includes('sandwich')) {
            const fastList = [
                'https://images.unsplash.com/photo-1568901346375-23c9450c58cd?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1513104890138-7c749659a591?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1576107232684-1279f3908594?w=600&auto=format&fit=crop&q=80',
                'https://images.unsplash.com/photo-1528735602780-2552fd46c7af?w=600&auto=format&fit=crop&q=80'
            ];
            return fastList[vIdx % fastList.length];
        }
    }

    return null;
}
window.getCuratedFoodPhoto = getCuratedFoodPhoto;

function getCulinaryThemeMeta(name, category = '', variationIndex = 0) {
    const cleanName = String(name || '').toLowerCase().trim();
    const cleanCat = String(category || '').toLowerCase().trim();

    // 1. Exact match
    for (const entry of CULINARY_PHOTO_MAP) {
        for (const k of entry.keys) {
            if (cleanName === k) {
                return entry;
            }
        }
    }

    // 2. Scored match
    let bestEntry = null;
    let highestScore = 0;
    for (const entry of CULINARY_PHOTO_MAP) {
        let entryScore = 0;
        for (const k of entry.keys) {
            const escapedK = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
            const wordBoundaryRegex = new RegExp('(?:^|\\s|_|-|\\/)' + escapedK + '(?:$|\\s|_|-|\\/)', 'i');
            if (wordBoundaryRegex.test(cleanName)) {
                const matchScore = k.length * 10;
                if (matchScore > entryScore) entryScore = matchScore;
            }
        }
        if (entryScore > 0) {
            if (cleanCat && (
                (entry.theme && cleanCat.includes(entry.theme)) ||
                (entry.badge && cleanCat.includes(entry.badge.toLowerCase()))
            )) {
                entryScore += 50;
            }
            if (entryScore > highestScore) {
                highestScore = entryScore;
                bestEntry = entry;
            }
        }
    }

    if (bestEntry) return bestEntry;

    if (cleanCat.includes('beverage') || cleanCat.includes('drink')) {
        return { icon: '☕', grad: ['#4E2F1D', '#2B160C'], badge: 'BEVERAGE' };
    }
    if (cleanCat.includes('snack') || cleanCat.includes('starter')) {
        return { icon: '🥟', grad: ['#6B3811', '#3D1C06'], badge: 'SNACK' };
    }
    if (cleanCat.includes('main') || cleanCat.includes('curry')) {
        return { icon: '🍗', grad: ['#691B14', '#390A06'], badge: 'MAIN' };
    }
    if (cleanCat.includes('dessert') || cleanCat.includes('sweet')) {
        return { icon: '🍰', grad: ['#4A152D', '#240715'], badge: 'DESSERT' };
    }
    return { icon: '🍽️', grad: ['#4A3B32', '#241B15'], badge: 'CAFE' };
}

const _svgFallbackCache = new Map();

function generateFallbackImage(name, category = '', variationIndex = 0) {
    const dishTitle = (name || "Dish").trim();
    const vIdx = Math.max(0, parseInt(variationIndex, 10) || 0);
    const cacheKey = `${dishTitle}::${category}::${vIdx}`;
    if (_svgFallbackCache.has(cacheKey)) {
        return _svgFallbackCache.get(cacheKey);
    }

    const meta = getCulinaryThemeMeta(dishTitle, category, variationIndex);
    const extraGrads = [
        ['#5A3D31', '#24160E'],
        ['#691B14', '#2C0B08'],
        ['#1A2E3B', '#0E1A22'],
        ['#2D3A1E', '#161D0F'],
        ['#4A152D', '#240715']
    ];
    const activeGrad = vIdx > 0 ? (extraGrads[vIdx % extraGrads.length]) : (meta.grad || ['#5A3D31', '#24160E']);
    const icon = meta.icon || '🍽️';
    const c1 = activeGrad[0];
    const c2 = activeGrad[1];
    const cleanLabel = dishTitle.length > 22 ? dishTitle.substring(0, 20) + '..' : dishTitle;
    const badgeText = vIdx > 0 ? `${meta.badge || 'GOURMET'} #${vIdx + 1}` : (meta.badge || 'GOURMET');

    const safeTitle = cleanLabel.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
    const safeBadge = badgeText.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');

    // ⚡ Fast, vector-crisp SVG Data URI (Zero main-thread canvas allocation or bitmap encoding)
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 240 180" width="240" height="180"><defs><linearGradient id="g" x1="0%" y1="0%" x2="100%" y2="100%"><stop offset="0%" stop-color="${c1}"/><stop offset="100%" stop-color="${c2}"/></linearGradient></defs><rect width="240" height="180" fill="url(#g)"/><circle cx="120" cy="75" r="44" fill="none" stroke="rgba(255,255,255,0.15)" stroke-width="2"/><text x="120" y="86" font-size="38" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">${icon}</text><rect x="14" y="138" width="212" height="28" rx="6" fill="rgba(0,0,0,0.45)"/><text x="120" y="156" font-size="12" font-weight="bold" fill="#ffffff" text-anchor="middle" font-family="-apple-system,BlinkMacSystemFont,Segoe UI,Roboto,sans-serif">${safeTitle}</text><text x="226" y="20" fill="rgba(255,255,255,0.7)" font-family="sans-serif" font-size="8.5" font-weight="900" text-anchor="end">${safeBadge}</text></svg>`;

    const uri = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg).replace(/'/g, '%27')}`;
    if (_svgFallbackCache.size >= 500) {
        const oldestKey = _svgFallbackCache.keys().next().value;
        _svgFallbackCache.delete(oldestKey);
    }
    _svgFallbackCache.set(cacheKey, uri);
    return uri;
}
window.generateFallbackImage = generateFallbackImage;

function getGourmetFoodImage(name, category = '', variationIndex = 0) {
    return getCuratedFoodPhoto(name, category, variationIndex) || generateFallbackImage(name, category, variationIndex);
}
window.getGourmetFoodImage = getGourmetFoodImage;

function getDishVariationCount(name, category = '') {
    if (!name && !category) return 4;
    const clean = String(name || '').toLowerCase().trim();
    const cleanCat = String(category || '').toLowerCase().trim();
    if (clean) {
        for (const entry of CULINARY_PHOTO_MAP) {
            for (const k of entry.keys) {
                if (clean === k) {
                    return (entry.urls && entry.urls.length > 0) ? entry.urls.length : 4;
                }
            }
        }
        let bestEntry = null;
        let highestScore = 0;
        for (const entry of CULINARY_PHOTO_MAP) {
            let entryScore = 0;
            for (const k of entry.keys) {
                const escapedK = k.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
                const wordBoundaryRegex = new RegExp('(?:^|\\s|_|-|\\/)' + escapedK + '(?:$|\\s|_|-|\\/)', 'i');
                if (wordBoundaryRegex.test(clean)) {
                    const matchScore = k.length * 10;
                    if (matchScore > entryScore) entryScore = matchScore;
                }
            }
            if (entryScore > 0) {
                if (cleanCat && (
                    (entry.theme && cleanCat.includes(entry.theme)) ||
                    (entry.badge && cleanCat.includes(entry.badge.toLowerCase())) ||
                    entry.keys.some(k => cleanCat.includes(k) || k.includes(cleanCat))
                )) {
                    entryScore += 50;
                }
                if (entryScore > highestScore) {
                    highestScore = entryScore;
                    bestEntry = entry;
                }
            }
        }
        if (bestEntry && bestEntry.urls && bestEntry.urls.length > 0) {
            return bestEntry.urls.length;
        }
    }
    return 4;
}
window.getDishVariationCount = getDishVariationCount;

const defaultMenu = [
    { id: 1, name: "Samosa", category: "Snacks", price: 15, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80&fm=webp" },
    { id: 2, name: "Tea", category: "Beverages", price: 10, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80&fm=webp" },
    { id: 3, name: "Chicken Curry", category: "Main Course", price: 140, /* baseline price: 150 */ stock: 4, stockQty: 4, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80&fm=webp" },
    { id: 4, name: "Masala Coke", category: "Beverages", price: 40, stock: 15, stockQty: 15, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80&fm=webp" }
];
window.defaultMenu = defaultMenu;

function isDefaultTemplateMenu(items) {
    if (!Array.isArray(items) || items.length === 0 || items.length > 4) return false;
    const defaultNames = new Set(['samosa', 'tea', 'chicken curry', 'masala coke']);
    return items.every(m => m && m.name && defaultNames.has(String(m.name).trim().toLowerCase()));
}
window.isDefaultTemplateMenu = isDefaultTemplateMenu;

function isMenuCustomized() {
    try {
        if (typeof localStorage !== 'undefined') {
            if (localStorage.getItem('billnaw_menu_customized') === 'true') return true;
            if (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_auth_token')) return true;
        }
        if (typeof shopProfile !== 'undefined' && (shopProfile?.storeCode || shopProfile?.id)) return true;
    } catch(e) {}
    return false;
}
window.isMenuCustomized = isMenuCustomized;

function markMenuCustomized() {
    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('billnaw_menu_customized', 'true');
        }
    } catch(e) {}
}
window.markMenuCustomized = markMenuCustomized;

// Baseline seeding: strictly restricted to unauthenticated demo sessions
const isAuthStoreSession = (function() {
    try {
        return Boolean(
            localStorage.getItem('billnaw_auth_token') ||
            localStorage.getItem('billnaw_shop_session') ||
            localStorage.getItem('billnaw_auth_mode') === 'authenticated'
        );
    } catch(e) { return false; }
})();

if (!isAuthStoreSession && !isMenuCustomized()) {
    if (!menuItems || menuItems.length === 0) {
        menuItems = [...defaultMenu];
        window.menuItems = menuItems;
    }
    if (!menuCategories || menuCategories.length === 0) {
        menuCategories = ["All", "Snacks", "Beverages", "Main Course"];
        window.menuCategories = menuCategories;
    }
} else {
    // Authenticated store: preserve empty menu or rehydrate from saved session snapshot
    try {
        const sessRaw = localStorage.getItem('billnaw_shop_session');
        if (sessRaw) {
            const sess = JSON.parse(sessRaw);
            if (Array.isArray(sess?.shop?.menu) && sess.shop.menu.length > 0 && (!menuItems || menuItems.length === 0 || isDefaultTemplateMenu(menuItems))) {
                menuItems = sess.shop.menu;
                window.menuItems = menuItems;
            }
            if (Array.isArray(sess?.shop?.categories) && sess.shop.categories.length > 0 && (!menuCategories || menuCategories.length === 0)) {
                menuCategories = sess.shop.categories;
                window.menuCategories = menuCategories;
            }
        }
    } catch(e) {}
}

async function compressImageFile(file, maxWidth = 360, maxHeight = 360, quality = 0.75) {
    if (!file) return null;
    return new Promise((resolve) => {
        const reader = new FileReader();
        reader.onload = (e) => {
            const img = new Image();
            img.onload = () => {
                const canvas = document.createElement('canvas');
                let w = img.width, h = img.height;
                if (w > h && w > maxWidth) {
                    h *= maxWidth / w;
                    w = maxWidth;
                } else if (h > maxHeight) {
                    w *= maxHeight / h;
                    h = maxHeight;
                }
                canvas.width = Math.round(w);
                canvas.height = Math.round(h);
                const ctx = canvas.getContext('2d');
                ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
                try {
                    resolve(canvas.toDataURL('image/webp', quality));
                } catch(err) {
                    resolve(canvas.toDataURL('image/jpeg', quality));
                }
            };
            img.onerror = () => resolve(e.target.result);
            img.src = e.target.result;
        };
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(file);
    });
}
window.compressImageFile = compressImageFile;

async function compressImageBase64(base64Str, maxWidth = 360, maxHeight = 360, quality = 0.75) {
    if (!base64Str || !base64Str.startsWith('data:image')) return base64Str;
    return new Promise((resolve) => {
        const img = new Image();
        img.onload = () => {
            const canvas = document.createElement('canvas');
            let w = img.width, h = img.height;
            if (w > h && w > maxWidth) {
                h *= maxWidth / w;
                w = maxWidth;
            } else if (h > maxHeight) {
                w *= maxHeight / h;
                h = maxHeight;
            }
            canvas.width = Math.round(w);
            canvas.height = Math.round(h);
            const ctx = canvas.getContext('2d');
            ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
            try {
                resolve(canvas.toDataURL('image/webp', quality));
            } catch(err) {
                resolve(canvas.toDataURL('image/jpeg', quality));
            }
        };
        img.onerror = () => resolve(base64Str);
        img.src = base64Str;
    });
}
window.compressImageBase64 = compressImageBase64;

// GST Engine & Helpers
function getStoreGstConfig() {
    const mode = (shopProfile && shopProfile.gstMode) ? shopProfile.gstMode : 'inclusive';
    const defaultRate = (shopProfile && shopProfile.defaultGstRate !== undefined && !isNaN(shopProfile.defaultGstRate)) 
        ? Number(shopProfile.defaultGstRate) 
        : 5;
    return { mode, defaultRate };
}
window.getStoreGstConfig = getStoreGstConfig;

function handleGstModeChange() {
    const select = document.getElementById('gstPricingModeInput');
    if (!select) return;
    const mode = select.value;
    const desc = document.getElementById('gstModeDesc');
    const rateGroup = document.getElementById('defaultGstRateGroup');
    if (mode === 'inclusive') {
        if (desc) desc.innerText = "All menu prices INCLUDE GST. The rate on your menu is the final amount the customer pays; GST is calculated backward on receipts.";
        if (rateGroup) rateGroup.style.display = 'block';
    } else if (mode === 'exclusive') {
        if (desc) desc.innerText = "All menu prices EXCLUDE GST. The rate on your menu is before tax; GST is added on top during billing & checkout.";
        if (rateGroup) rateGroup.style.display = 'block';
    } else {
        if (desc) desc.innerText = "No GST applied (0% / Tax-Exempt). Menu rates are billed directly without tax.";
        if (rateGroup) rateGroup.style.display = 'none';
    }
}
window.handleGstModeChange = handleGstModeChange;

function calculateOrderTotals(items, discountObj = null) {
    const { mode, defaultRate } = getStoreGstConfig();
    let rawGross = 0;
    let totalTax = 0;
    let finalTotal = 0;
    let discountAmount = 0;
    let discountType = discountObj?.type || 'percent';
    let discountVal = Number(discountObj?.value) || 0;
    let discountReason = discountObj?.reason || '';
    let gstSummary = {};

    if (!items || !items.length) {
        return { 
            grossSubtotal: 0,
            subtotal: 0, 
            discountAmount: 0,
            discountType,
            discountVal,
            discountReason,
            totalTax: 0, 
            finalTotal: 0, 
            gstMode: mode, 
            defaultRate,
            gstSummary: {}
        };
    }

    // Calculate raw gross amount of all items
    items.forEach(item => {
        const rate = Number(item.price) || 0;
        const qty = Number(item.qty) || 0;
        rawGross += (rate * qty);
    });

    if (discountVal > 0) {
        if (discountType === 'percent') {
            discountAmount = Math.round(((rawGross * discountVal) / 100) * 100) / 100;
        } else {
            discountAmount = Math.min(rawGross, discountVal);
        }
    }
    discountAmount = Math.min(rawGross, Math.max(0, discountAmount));

    const discountedGross = Math.max(0, rawGross - discountAmount);
    const discountRatio = rawGross > 0 ? (discountedGross / rawGross) : 1;

    let computedTaxableSubtotal = 0;

    if (mode === 'exclusive') {
        items.forEach(item => {
            const rate = Number(item.price) || 0;
            const qty = Number(item.qty) || 0;
            const itemGross = rate * qty;
            const itemDiscounted = itemGross * discountRatio;
            const itemGstRate = (item.gstRate !== undefined && item.gstRate !== null && item.gstRate !== '' && !isNaN(item.gstRate) && Number(item.gstRate) >= 0)
                ? Number(item.gstRate)
                : defaultRate;
            const itemTax = (itemDiscounted * itemGstRate) / 100;
            computedTaxableSubtotal += itemDiscounted;
            totalTax += itemTax;

            if (itemGstRate > 0) {
                const rKey = String(itemGstRate);
                if (!gstSummary[rKey]) gstSummary[rKey] = { rate: itemGstRate, base: 0, tax: 0, cgst: 0, sgst: 0 };
                gstSummary[rKey].base += itemDiscounted;
                gstSummary[rKey].tax += itemTax;
                gstSummary[rKey].cgst += itemTax / 2;
                gstSummary[rKey].sgst += itemTax / 2;
            }
        });
        finalTotal = computedTaxableSubtotal + totalTax;
    } else if (mode === 'none') {
        computedTaxableSubtotal = discountedGross;
        totalTax = 0;
        finalTotal = discountedGross;
        gstSummary = {};
    } else {
        // inclusive mode
        items.forEach(item => {
            const rate = Number(item.price) || 0;
            const qty = Number(item.qty) || 0;
            const itemGross = rate * qty;
            const itemDiscounted = itemGross * discountRatio;
            const itemGstRate = (item.gstRate !== undefined && item.gstRate !== null && item.gstRate !== '' && !isNaN(item.gstRate) && Number(item.gstRate) >= 0)
                ? Number(item.gstRate)
                : defaultRate;
            const basePrice = itemGstRate > 0 ? (itemDiscounted / (1 + (itemGstRate / 100))) : itemDiscounted;
            const itemTax = itemDiscounted - basePrice;
            computedTaxableSubtotal += basePrice;
            totalTax += itemTax;

            if (itemGstRate > 0) {
                const rKey = String(itemGstRate);
                if (!gstSummary[rKey]) gstSummary[rKey] = { rate: itemGstRate, base: 0, tax: 0, cgst: 0, sgst: 0 };
                gstSummary[rKey].base += basePrice;
                gstSummary[rKey].tax += itemTax;
                gstSummary[rKey].cgst += itemTax / 2;
                gstSummary[rKey].sgst += itemTax / 2;
            }
        });
        finalTotal = discountedGross;
    }

    return {
        grossSubtotal: Math.round(rawGross * 100) / 100,
        subtotal: Math.round(computedTaxableSubtotal * 100) / 100,
        discountAmount: Math.round(discountAmount * 100) / 100,
        discountType,
        discountVal,
        discountReason,
        totalTax: Math.round(totalTax * 100) / 100,
        finalTotal: Math.round(finalTotal * 100) / 100,
        gstMode: mode,
        defaultRate,
        gstSummary
    };
}
window.calculateOrderTotals = calculateOrderTotals;

// IndexedDB Persistence Layer with Graceful Memory & Offline Fallback
const idbMemoryStore = {};
const idb = {
    db: null, 
    initPromise: null,
    init: function() {
        if (typeof indexedDB === 'undefined') {
            return Promise.resolve();
        }
        if (this.initPromise) return this.initPromise;
        this.initPromise = new Promise((resolve) => {
            let settled = false;
            const finish = () => {
                if (settled) return;
                settled = true;
                if (openTimer) clearTimeout(openTimer);
                resolve();
            };
            const openTimer = setTimeout(() => {
                console.warn('[IDB] Open timed out after 3000ms, falling back to storage.');
                this.initPromise = null;
                finish();
            }, 3000);
            try {
                const req = indexedDB.open('CafePOS_DB', 2);
                req.onblocked = () => {
                    console.warn('[IDB] Database open blocked by another tab, falling back to storage.');
                    this.initPromise = null;
                    finish();
                };
                req.onupgradeneeded = (e) => { 
                    const db = e.target.result;
                    if (!db.objectStoreNames.contains('store')) {
                        db.createObjectStore('store'); 
                    }
                    // Version 2: High-Performance Indexed Object Stores
                    if (!db.objectStoreNames.contains('orders')) {
                        const orderStore = db.createObjectStore('orders', { keyPath: 'id' });
                        orderStore.createIndex('by_date', 'createdAt', { unique: false });
                        orderStore.createIndex('by_status', 'status', { unique: false });
                        orderStore.createIndex('by_customer', 'customerPhone', { unique: false });
                        orderStore.createIndex('by_staff', 'staffId', { unique: false });
                    }
                    if (!db.objectStoreNames.contains('kot_records')) {
                        const kotStore = db.createObjectStore('kot_records', { keyPath: 'id' });
                        kotStore.createIndex('by_table', 'tableNumber', { unique: false });
                        kotStore.createIndex('by_date', 'createdAt', { unique: false });
                        kotStore.createIndex('by_status', 'status', { unique: false });
                    }
                    if (!db.objectStoreNames.contains('menu_items')) {
                        const menuStore = db.createObjectStore('menu_items', { keyPath: 'id' });
                        menuStore.createIndex('by_category', 'category', { unique: false });
                        menuStore.createIndex('by_name', 'name', { unique: false });
                    }
                    if (!db.objectStoreNames.contains('offline_sync_queue')) {
                        const queueStore = db.createObjectStore('offline_sync_queue', { keyPath: 'id', autoIncrement: true });
                        queueStore.createIndex('timestamp', 'timestamp', { unique: false });
                        queueStore.createIndex('status', 'status', { unique: false });
                    }
                    if (!db.objectStoreNames.contains('local_settings')) {
                        db.createObjectStore('local_settings', { keyPath: 'key' });
                    }
                };
                req.onsuccess = (e) => {
                    this.db = e.target.result;
                    this.db.onversionchange = () => {
                        try { this.db.close(); } catch (_) {}
                        this.db = null;
                        this.initPromise = null;
                    };
                    finish();
                };
                req.onerror = (e) => {
                    console.warn('[IDB] Opening failed, falling back to storage:', e);
                    this.initPromise = null;
                    finish();
                };
            } catch(err) {
                console.warn('[IDB] Exception during open:', err);
                this.initPromise = null;
                finish();
            }
        });
        return this.initPromise;
    },
    queryByIndex: async function(storeName, indexName, range = null, limit = 50) {
        await this.init();
        if (!this.db || !this.db.objectStoreNames.contains(storeName)) return [];
        return new Promise((resolve) => {
            try {
                const tx = this.db.transaction(storeName, 'readonly');
                const store = tx.objectStore(storeName);
                const index = store.index(indexName);
                const req = range ? index.getAll(range, limit) : index.getAll(null, limit);
                req.onsuccess = () => resolve(req.result || []);
                req.onerror = () => resolve([]);
            } catch(e) {
                resolve([]);
            }
        });
    },
    get: async function(key) {
        await this.init(); 
        if (!this.db) {
            return idbMemoryStore[key] !== undefined ? idbMemoryStore[key] : null;
        }
        return new Promise((resolve) => { 
            try {
                const tx = this.db.transaction('store', 'readonly'); 
                const req = tx.objectStore('store').get(key); 
                req.onsuccess = () => resolve(req.result); 
                req.onerror = () => resolve(idbMemoryStore[key] || null); 
            } catch (e) {
                resolve(idbMemoryStore[key] || null);
            }
        });
    },
    set: async function(key, val) {
        await this.init(); 
        idbMemoryStore[key] = val;
        if (!this.db) return;
        return new Promise((resolve) => {
            try {
                const tx = this.db.transaction('store', 'readwrite'); 
                tx.objectStore('store').put(val, key);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
                tx.onabort = () => resolve(false);
            } catch (e) { resolve(false); }
        });
    },
    delete: async function(key) {
        await this.init();
        delete idbMemoryStore[key];
        if (!this.db) return;
        return new Promise((resolve) => {
            try {
                const tx = this.db.transaction('store', 'readwrite');
                tx.objectStore('store').delete(key);
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
                tx.onabort = () => resolve(false);
            } catch (e) { resolve(false); }
        });
    },
    del: async function(key) {
        return this.delete(key);
    },
    clear: async function(key) {
        await this.init();
        if (key) {
            delete idbMemoryStore[key];
        } else {
            Object.keys(idbMemoryStore).forEach(k => delete idbMemoryStore[k]);
        }
        if (!this.db) return;
        return new Promise((resolve) => {
            try {
                const tx = this.db.transaction('store', 'readwrite');
                if (key) {
                    tx.objectStore('store').delete(key);
                } else {
                    tx.objectStore('store').clear();
                }
                tx.oncomplete = () => resolve(true);
                tx.onerror = () => resolve(false);
                tx.onabort = () => resolve(false);
            } catch (e) { resolve(false); }
        });
    }
};
window.idb = idb;

// ============================================================
// PERFORMANCE & TOUCH PROTECTION UTILITIES (Tier 1 Architecture)
// ============================================================

function debounce(func, wait = 250) {
    let timeout = null;
    return function executedFunction(...args) {
        const later = () => {
            clearTimeout(timeout);
            func.apply(this, args);
        };
        clearTimeout(timeout);
        timeout = setTimeout(later, wait);
    };
}
window.debounce = debounce;

// Pre-bound debounced handlers for Tier 1 search responsiveness
const debouncedRenderOrdersLogModalCards = debounce(() => {
    if (typeof renderOrdersLogModalCards === 'function') renderOrdersLogModalCards();
}, 250);
window.debouncedRenderOrdersLogModalCards = debouncedRenderOrdersLogModalCards;

const debouncedRenderDashboardAnalytics = debounce(() => {
    if (typeof renderDashboardAnalytics === 'function') renderDashboardAnalytics();
}, 250);
window.debouncedRenderDashboardAnalytics = debouncedRenderDashboardAnalytics;

const debouncedFilterCustomersUI = debounce(() => {
    if (typeof filterCustomersUI === 'function') filterCustomersUI();
}, 250);
window.debouncedFilterCustomersUI = debouncedFilterCustomersUI;

const debouncedFilterKhataList = debounce(() => {
    if (typeof filterKhataList === 'function') filterKhataList();
}, 250);
window.debouncedFilterKhataList = debouncedFilterKhataList;

const debouncedFilterCatalogTable = debounce(() => {
    if (typeof filterCatalogTable === 'function') filterCatalogTable();
}, 250);
window.debouncedFilterCatalogTable = debouncedFilterCatalogTable;

const _inFlightApiMap = new Map();

async function executeDeduplicatedRequest(key, requestFn) {
    if (_inFlightApiMap.has(key)) {
        return _inFlightApiMap.get(key);
    }
    const promise = (async () => {
        try {
            return await requestFn();
        } finally {
            _inFlightApiMap.delete(key);
        }
    })();
    _inFlightApiMap.set(key, promise);
    return promise;
}
window.executeDeduplicatedRequest = executeDeduplicatedRequest;

function withActionLock(buttonEl, asyncCallback, minLockMs = 600) {
    if (!buttonEl) return asyncCallback();
    if (buttonEl.getAttribute('data-action-locked') === 'true') {
        return Promise.resolve();
    }
    const startTime = Date.now();
    buttonEl.setAttribute('data-action-locked', 'true');
    buttonEl.setAttribute('data-action-locked-at', String(startTime));

    const unlock = () => {
        const elapsed = Date.now() - startTime;
        const remaining = Math.max(0, minLockMs - elapsed);
        setTimeout(() => {
            if (buttonEl) {
                buttonEl.removeAttribute('data-action-locked');
                buttonEl.removeAttribute('data-action-locked-at');
            }
        }, remaining);
    };

    try {
        const result = asyncCallback();
        if (result && typeof result.then === 'function') {
            return result.then(res => {
                unlock();
                return res;
            }).catch(err => {
                unlock();
                throw err;
            });
        } else {
            unlock();
            return result;
        }
    } catch(err) {
        unlock();
        throw err;
    }
}
window.withActionLock = withActionLock;

function setupTouchProtection() {
    if (typeof window === 'undefined' || window._touchProtectionInitialized) return;
    window._touchProtectionInitialized = true;

    let _lastTapTime = 0;
    let _lastTapTarget = null;
    let _lastStepperTime = 0;

    // Passive listener preserves Android/iOS GPU compositor scrolling on low-RAM phones
    window.addEventListener('touchstart', () => {}, { passive: true });

    // Global tap debouncing and in-flight action lock enforcement
    window.addEventListener('click', (e) => {
        const btn = e.target && e.target.closest && e.target.closest('button, .item-card, .table-btn, .cat-chip, .action-dropdown-item');
        if (!btn) return;

        const now = Date.now();

        // Action-locked element suppression (self-heal if lock was orphaned > 15s across app-switch)
        if (btn.getAttribute('data-action-locked') === 'true') {
            const lockedAt = Number(btn.getAttribute('data-action-locked-at') || 0);
            if (lockedAt > 0 && (now - lockedAt) > 15000) {
                btn.removeAttribute('data-action-locked');
                btn.removeAttribute('data-action-locked-at');
                btn.disabled = false;
            } else {
                e.preventDefault();
                e.stopImmediatePropagation();
                return;
            }
        }

        // Fast quantity stepper throttling (+ / - buttons at 180ms)
        const isStepper = btn.classList.contains('qty-btn') || btn.classList.contains('cart-stepper-btn') || btn.innerText === '+' || btn.innerText === '-';
        if (isStepper) {
            if (now - _lastStepperTime < 180) {
                e.preventDefault();
                e.stopImmediatePropagation();
                return;
            }
            _lastStepperTime = now;
            _lastTapTime = now;
            _lastTapTarget = btn;
            return;
        }

        // Duplicate button tap suppression (300ms debounce on exact same button; handle clock reset cleanly)
        if (btn === _lastTapTarget && now >= _lastTapTime && (now - _lastTapTime < 300)) {
            e.preventDefault();
            e.stopImmediatePropagation();
            return;
        }

        _lastTapTime = now;
        _lastTapTarget = btn;
    }, true);
}
window.setupTouchProtection = setupTouchProtection;

// POS Multi-Terminal Mesh BroadcastChannel
const posMeshChannel = (typeof BroadcastChannel !== 'undefined') ? new BroadcastChannel('billnaw_pos_mesh') : null;

function broadcastMeshEvent(eventData) {
    if (posMeshChannel && eventData && typeof eventData === 'object') {
        const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        const payload = eventData.storeCode !== undefined ? eventData : { ...eventData, storeCode: sc || '' };
        try { posMeshChannel.postMessage(payload); } catch(e) {}
    }
}
window.broadcastMeshEvent = broadcastMeshEvent;

// Tombstone Tracking for Menu & Staff Sync (Prevents Zombie Resurrection Bug)
function getDeletedMenuItemIds() {
    try {
        const raw = localStorage.getItem('billnaw_deleted_menu_ids');
        return raw ? JSON.parse(raw) : [];
    } catch(e) {
        return [];
    }
}
window.getDeletedMenuItemIds = getDeletedMenuItemIds;

function recordDeletedMenuItemId(id) {
    if (!id) return;
    try {
        const list = getDeletedMenuItemIds();
        const idStr = String(id);
        if (!list.includes(idStr)) {
            list.push(idStr);
            localStorage.setItem('billnaw_deleted_menu_ids', JSON.stringify(list.slice(-500)));
        }
    } catch(e) {}
}
window.recordDeletedMenuItemId = recordDeletedMenuItemId;

function removeDeletedMenuItemId(id) {
    if (!id) return;
    try {
        const list = getDeletedMenuItemIds();
        const idStr = String(id);
        const filtered = list.filter(x => String(x) !== idStr);
        localStorage.setItem('billnaw_deleted_menu_ids', JSON.stringify(filtered));
    } catch(e) {}
}
window.removeDeletedMenuItemId = removeDeletedMenuItemId;

function getDeletedMenuItemNames() {
    try {
        const raw = localStorage.getItem('billnaw_deleted_menu_names');
        return raw ? JSON.parse(raw) : [];
    } catch(e) {
        return [];
    }
}
window.getDeletedMenuItemNames = getDeletedMenuItemNames;

function recordDeletedMenuItemName(name) {
    if (!name || typeof name !== 'string') return;
    const clean = name.trim().toLowerCase();
    if (!clean) return;
    try {
        const list = getDeletedMenuItemNames();
        if (!list.includes(clean)) {
            list.push(clean);
            localStorage.setItem('billnaw_deleted_menu_names', JSON.stringify(list.slice(-500)));
        }
    } catch(e) {}
}
window.recordDeletedMenuItemName = recordDeletedMenuItemName;

function removeDeletedMenuItemName(name) {
    if (!name || typeof name !== 'string') return;
    const clean = name.trim().toLowerCase();
    if (!clean) return;
    try {
        const list = getDeletedMenuItemNames();
        const filtered = list.filter(x => x !== clean);
        localStorage.setItem('billnaw_deleted_menu_names', JSON.stringify(filtered));
    } catch(e) {}
}
window.removeDeletedMenuItemName = removeDeletedMenuItemName;

function getDeletedStaffIds() {
    try {
        const raw = localStorage.getItem('billnaw_deleted_staff_ids');
        return raw ? JSON.parse(raw) : [];
    } catch(e) {
        return [];
    }
}
window.getDeletedStaffIds = getDeletedStaffIds;

function recordDeletedStaffId(id) {
    if (!id) return;
    try {
        const list = getDeletedStaffIds();
        const idStr = String(id);
        if (!list.includes(idStr)) {
            list.push(idStr);
            localStorage.setItem('billnaw_deleted_staff_ids', JSON.stringify(list.slice(-200)));
        }
    } catch(e) {}
}
window.recordDeletedStaffId = recordDeletedStaffId;

function removeDeletedStaffId(id) {
    if (!id) return;
    try {
        const list = getDeletedStaffIds();
        const idStr = String(id);
        const filtered = list.filter(x => String(x) !== idStr);
        localStorage.setItem('billnaw_deleted_staff_ids', JSON.stringify(filtered));
    } catch(e) {}
}
window.removeDeletedStaffId = removeDeletedStaffId;

// Web Audio Service Bell & Notification Synthesizer (Tier 1 Cross-Device Alert)
let _sharedAudioCtx = null;

function unlockAudioContextOnGesture() {
    if (typeof window === 'undefined') return;
    const unlock = () => {
        try {
            const AudioCtx = window.AudioContext || window.webkitAudioContext;
            if (AudioCtx) {
                if (!_sharedAudioCtx || _sharedAudioCtx.state === 'closed') {
                    _sharedAudioCtx = new AudioCtx();
                }
                if (_sharedAudioCtx && _sharedAudioCtx.state === 'suspended') {
                    _sharedAudioCtx.resume().catch(() => {});
                }
            }
        } catch (_) {}
        document.removeEventListener('click', unlock);
        document.removeEventListener('touchstart', unlock);
    };
    document.addEventListener('click', unlock, { once: true, passive: true });
    document.addEventListener('touchstart', unlock, { once: true, passive: true });
}
window.unlockAudioContextOnGesture = unlockAudioContextOnGesture;

function playAlertSound(type = 'bell') {
    if (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_billing_alert_muted') === 'true') {
        return;
    }
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;

        if (!_sharedAudioCtx || _sharedAudioCtx.state === 'closed') {
            _sharedAudioCtx = new AudioCtx();
        }
        const ctx = _sharedAudioCtx;
        if (ctx.state === 'suspended') {
            ctx.resume().catch(() => {});
        }

        const now = ctx.currentTime;

        // Multi-tone resonant service bell chime (high crisp primary + harmonic overtone)
        const osc1 = ctx.createOscillator();
        const osc2 = ctx.createOscillator();
        const gain1 = ctx.createGain();
        const gain2 = ctx.createGain();

        // Primary bell note (D6 ~ 1174.66 Hz) with subtle decay
        osc1.type = 'sine';
        osc1.frequency.setValueAtTime(1174.66, now);
        osc1.frequency.exponentialRampToValueAtTime(1170.0, now + 0.8);

        // Overtone chime (A6 ~ 1760 Hz) for bright metallic sparkle
        osc2.type = 'triangle';
        osc2.frequency.setValueAtTime(1760.0, now);
        osc2.frequency.exponentialRampToValueAtTime(1755.0, now + 0.5);

        // Attack & Exponential Decay Envelopes
        gain1.gain.setValueAtTime(0.001, now);
        gain1.gain.linearRampToValueAtTime(0.35, now + 0.015);
        gain1.gain.exponentialRampToValueAtTime(0.001, now + 0.85);

        gain2.gain.setValueAtTime(0.001, now);
        gain2.gain.linearRampToValueAtTime(0.18, now + 0.012);
        gain2.gain.exponentialRampToValueAtTime(0.001, now + 0.5);

        osc1.connect(gain1);
        gain1.connect(ctx.destination);
        osc2.connect(gain2);
        gain2.connect(ctx.destination);

        osc1.start(now);
        osc2.start(now);
        osc1.stop(now + 0.9);
        osc2.stop(now + 0.9);

        // Haptic pulse on mobile terminals
        if (typeof navigator !== 'undefined' && typeof navigator.vibrate === 'function') {
            try { navigator.vibrate([160, 80, 160]); } catch (_) {}
        }
    } catch (e) {
        console.warn('[playAlertSound] Audio synthesis warning:', e);
    }
}
window.playAlertSound = playAlertSound;

const _recentBillingAlerts = new Map();

function triggerBillingReadyAlert(tableId, tableName, staffName) {
    const key = String(tableId || 'active');
    const now = Date.now();
    const last = _recentBillingAlerts.get(key) || 0;
    // Deduplicate within 3 seconds to prevent double ding from mesh + cloud snapshot
    if (now - last < 3000) return;
    _recentBillingAlerts.set(key, now);

    if (typeof playAlertSound === 'function') {
        playAlertSound('bell');
    }
    if (typeof showToast === 'function') {
        const name = tableName || (typeof getTableName === 'function' ? getTableName(tableId) : `Table ${tableId}`);
        const by = staffName || 'Floor Server';
        showToast(`🔔 ${name} is Ready for Billing! (${by})`, 'info');
    }
    if (typeof syncTableUI === 'function') {
        syncTableUI();
    }
}
window.triggerBillingReadyAlert = triggerBillingReadyAlert;

const _recentAddonAlerts = new Map();
function triggerItemAddedAlert(tableId, tableName, itemName, staffName, addonAddedAt, opts) {
    if (typeof isBillingAlertEligibleRole === 'function' && !isBillingAlertEligibleRole()) return;
    const now = Date.now();
    if (typeof addonAddedAt === 'number' && Number.isFinite(addonAddedAt) && addonAddedAt > 0 && (now - addonAddedAt) > 90000) {
        return;
    }
    const key = String(tableId || tableName || 'unknown');
    const last = _recentAddonAlerts.get(key) || 0;
    if (now - last < 8000) return;
    if (_recentAddonAlerts.size > 100) {
        for (const [k, ts] of _recentAddonAlerts.entries()) {
            if (now - ts >= 8000) _recentAddonAlerts.delete(k);
        }
    }
    _recentAddonAlerts.set(key, now);

    const rawName = String(tableName || (tableId ? `Table ${tableId}` : 'Table')).trim();
    const displayTable = /^table\b/i.test(rawName) ? rawName : `Table ${rawName}`;
    const cleanItem = String(itemName || '').trim();
    const by = String(staffName || 'Staff').trim();
    const itemPart = cleanItem ? `${cleanItem} added` : 'item added';

    // Subtle toast notification only (reserve audio bell strictly for Ready for Billing)
    if (typeof showToast === 'function') {
        showToast(`${displayTable}: ${itemPart} by ${by}`, 'info');
    }
    if (!(opts && opts.skipSyncUI) && typeof syncTableUI === 'function') {
        syncTableUI();
    }
}
window.triggerItemAddedAlert = triggerItemAddedAlert;

function clearAlertDedupeCaches() {
    if (typeof _recentBillingAlerts !== 'undefined' && _recentBillingAlerts && typeof _recentBillingAlerts.clear === 'function') {
        _recentBillingAlerts.clear();
    }
    if (typeof _recentAddonAlerts !== 'undefined' && _recentAddonAlerts && typeof _recentAddonAlerts.clear === 'function') {
        _recentAddonAlerts.clear();
    }
}
window.clearAlertDedupeCaches = clearAlertDedupeCaches;

function isBillingAlertEligibleRole() {
    if (typeof window !== 'undefined' && window.isTerminalLocked) return false;
    try {
        if (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true') return false;
    } catch (_) {}
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) return false;
    const activeStaffObj = (typeof window !== 'undefined' && window.currentStaff) || (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const rawRole = (activeStaffObj && activeStaffObj.role)
        ? activeStaffObj.role
        : ((typeof window !== 'undefined' && window.currentRole) ? window.currentRole : '');
    const norm = String(rawRole || '').trim().toLowerCase();
    if (!norm) return false;
    const isFloorOrKitchen = (
        norm === 'floor server' || norm === 'server' || norm === 'waiter' ||
        norm === 'kitchen chef' || norm === 'chef' || norm === 'kitchen'
    );
    if (isFloorOrKitchen) return false;
    if (typeof isBluetoothPrinterConnected === 'function' && isBluetoothPrinterConnected()) return true;
    return norm === 'cashier' || norm === 'admin' || norm === 'manager' || norm === 'owner' || norm === 'billing cashier';
}

function isOrderVoided(o) {
    return Boolean(o && (
        String(o.status || '').toUpperCase() === 'VOID' ||
        o.isVoided === true ||
        o.voided === true ||
        Boolean(o.void_audit)
    ));
}

function _parseOrderComparableTs(o) {
    const raw = o && (o.updatedAt ?? o.editedAt ?? o.settled_at ?? o.created_at ?? o.createdAt);
    if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
    if (typeof raw === 'string' && raw.trim() !== '') {
        const num = Number(raw);
        if (Number.isFinite(num) && num > 0) return num;
        const parsed = Date.parse(raw);
        if (Number.isFinite(parsed)) return parsed;
    }
    return 0;
}

function _shouldAcceptIncomingOrder(existing, incoming) {
    if (!incoming) return false;
    if (!existing) return true;
    const incomingVoid = isOrderVoided(incoming);
    const existingVoid = isOrderVoided(existing);
    if (incomingVoid && !existingVoid) return true;
    if (existingVoid && !incomingVoid) return false;
    const rawIncVer = Number(incoming.editVersion);
    const rawExVer = Number(existing.editVersion);
    const incVer = (Number.isFinite(rawIncVer) && rawIncVer >= 0) ? rawIncVer : 0;
    const exVer = (Number.isFinite(rawExVer) && rawExVer >= 0) ? rawExVer : 0;
    if (incVer !== exVer) return incVer > exVer;
    return _parseOrderComparableTs(incoming) > _parseOrderComparableTs(existing);
}

function sanitizeStaffRecordForCloud(staffRecord) {
    if (!staffRecord || typeof staffRecord !== 'object') return staffRecord;
    const clone = { ...staffRecord };
    delete clone.initialOtp;
    delete clone.otp;
    delete clone.pin;
    return clone;
}

function _fnv1aHex(str) {
    const s = String(str || '');
    let v = 2166136261;
    for (let i = 0; i < s.length; i++) {
        v ^= s.charCodeAt(i);
        v = Math.imul(v, 16777619);
    }
    return (v >>> 0).toString(16);
}

function _isLegacyQuarantineTenant(storeCode, email) {
    const normCode = String(storeCode || '').trim().toUpperCase();
    if (normCode && _fnv1aHex(normCode) === '94af19ab') return true;
    const localEmail = String(email || '').trim().toLowerCase().split('@')[0];
    return localEmail.length >= 12 && _fnv1aHex(localEmail.slice(0, 12)) === '9528d87c';
}

function _mergeTableItemsWithSkuGuard({ baseItems = [], otherItems = [], prevTable = null, remoteTable = null, useLocalAsBase = false, allowConcurrentUnion = false }) {
    const prevKMap = (prevTable?.kotPrintedMap && typeof prevTable.kotPrintedMap === 'object' && !Array.isArray(prevTable.kotPrintedMap)) ? prevTable.kotPrintedMap : {};
    const remKMap = (remoteTable?.kotPrintedMap && typeof remoteTable.kotPrintedMap === 'object' && !Array.isArray(remoteTable.kotPrintedMap)) ? remoteTable.kotPrintedMap : {};
    const lookupMap = Object.create(null);
    for (const [k, v] of Object.entries(prevKMap)) {
        if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') lookupMap[k] = Number(v || 0);
    }
    for (const [k, v] of Object.entries(remKMap)) {
        if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
        const nVal = Number(v || 0);
        if (nVal > (lookupMap[k] || 0)) lookupMap[k] = nVal;
    }

    const baseTableObj = useLocalAsBase ? prevTable : remoteTable;
    const removedSet = new Set(
        (Array.isArray(baseTableObj?.removedItemIds) ? baseTableObj.removedItemIds : []).map(r => String(r).trim()).filter(Boolean)
    );
    const combined = [...(Array.isArray(baseItems) ? baseItems : [])];
    if (allowConcurrentUnion && Array.isArray(otherItems) && otherItems.length > 0 && Array.isArray(baseItems) && baseItems.length > 0) {
        otherItems.forEach(oi => {
            if (!oi || typeof oi !== 'object') return;
            const oiIdStr = (oi.id !== undefined && oi.id !== null) ? String(oi.id) : '';
            if (oiIdStr && removedSet.has(oiIdStr)) return;
            const oiQty = Number(oi.qty ?? oi.quantity ?? 1);
            if (!Number.isFinite(oiQty) || oiQty <= 0) return;
            const exists = combined.some(bi => {
                if (!bi || typeof bi !== 'object') return false;
                if (oiIdStr && bi.id !== undefined && bi.id !== null && String(bi.id) === oiIdStr) return true;
                return Boolean(bi.name && oi.name && bi.name === oi.name);
            });
            if (!exists) combined.push({ ...oi });
        });
    }

    const prunedMap = {};
    const mergedItems = combined.map(baseItem => {
        if (!baseItem || typeof baseItem !== 'object') return baseItem;
        const idStr = (baseItem.id !== undefined && baseItem.id !== null) ? String(baseItem.id) : '';
        const peerItem = Array.isArray(otherItems)
            ? otherItems.find(pi => pi && ((idStr && pi.id !== undefined && pi.id !== null && String(pi.id) === idStr) || (pi.name && baseItem.name && pi.name === baseItem.name)))
            : null;
        const pItem = useLocalAsBase ? baseItem : peerItem;
        const rItem = useLocalAsBase ? peerItem : baseItem;
        const qty = Number(baseItem.qty ?? baseItem.quantity ?? 1) || 0;
        const maxPrinted = Math.max(
            Number(baseItem.qtyKotPrinted || 0) || 0,
            Number(peerItem?.qtyKotPrinted || 0) || 0,
            idStr ? Number(lookupMap[idStr] || 0) : 0,
            baseItem.name ? Number(lookupMap[baseItem.name] || 0) : 0
        );
        const clampedPrinted = Math.min(qty, maxPrinted);
        if (clampedPrinted > 0) {
            if (idStr) prunedMap[idStr] = Math.max(prunedMap[idStr] || 0, clampedPrinted);
            if (baseItem.name) prunedMap[baseItem.name] = Math.max(prunedMap[baseItem.name] || 0, clampedPrinted);
        }
        let frozenPrice = Number(baseItem.price) || 0;
        let frozenRate = Number(baseItem.rate ?? baseItem.price) || 0;
        let frozenSnapAt = baseItem.priceSnapshotAt;
        if (pItem && rItem) {
            const pRate = Number(pItem.rate ?? pItem.price ?? 0);
            const rRate = Number(rItem.rate ?? rItem.price ?? 0);
            const pSnap = Number(pItem.priceSnapshotAt || 0);
            const rSnap = Number(rItem.priceSnapshotAt || 0);
            if ((pSnap > 0 && (rSnap === 0 || pSnap <= rSnap)) || (Number(pItem.qtyKotPrinted || 0) > 0 && Number(rItem.qtyKotPrinted || 0) === 0)) {
                frozenPrice = pRate;
                frozenRate = pRate;
                frozenSnapAt = pItem.priceSnapshotAt || baseItem.priceSnapshotAt;
            } else if (rSnap > 0) {
                frozenPrice = rRate;
                frozenRate = rRate;
                frozenSnapAt = rItem.priceSnapshotAt || baseItem.priceSnapshotAt;
            }
        }
        const nextItem = { ...baseItem, price: frozenPrice, rate: frozenRate };
        if (frozenSnapAt !== undefined) nextItem.priceSnapshotAt = frozenSnapAt;
        if (clampedPrinted > 0) nextItem.qtyKotPrinted = clampedPrinted;
        return nextItem;
    });

    return { items: mergedItems, kotPrintedMap: prunedMap };
}

function _parseClientTableTs(val) {
    if (typeof val === 'number' && Number.isFinite(val) && val > 0) return val;
    if (typeof val === 'string' && val.trim() !== '') {
        const asNum = Number(val);
        if (Number.isFinite(asNum) && asNum > 0) return asNum;
        const parsed = Date.parse(val);
        if (!Number.isNaN(parsed) && parsed > 0) return parsed;
    }
    return 0;
}

function _isSafeClientTableId(key) {
    return (
        typeof key === 'string' &&
        /^[A-Za-z0-9_-]{1,64}$/.test(key) &&
        !/^__.*__$/.test(key) &&
        key !== '__proto__' &&
        key !== 'constructor' &&
        key !== 'prototype' &&
        key !== 'toString' &&
        key !== 'valueOf' &&
        key !== 'hasOwnProperty'
    );
}

function _normalizeClientSessionId(val) {
    if (typeof val !== 'string' && typeof val !== 'number') return null;
    const s = String(val).trim();
    return /^[A-Za-z0-9_.:-]{1,128}$/.test(s) ? s : null;
}

function _isClientTableReset(tData) {
    if (!tData || typeof tData !== 'object' || Array.isArray(tData)) return false;
    const items = Array.isArray(tData.items) ? tData.items : [];
    if (items.length > 0) return false;
    const st = String(tData.status || '').trim().toLowerCase();
    return tData.occupied === false || st === 'empty' || st === 'vacant' || st === 'cleared' || st === 'available' || st === 'billed' || !st;
}

function _mergePendingTableEntry(prevTbl, nextTbl) {
    if (!prevTbl || typeof prevTbl !== 'object') return nextTbl;
    if (!nextTbl || typeof nextTbl !== 'object') return prevTbl;
    const prevIsReset = _isClientTableReset(prevTbl);
    const nextIsReset = _isClientTableReset(nextTbl);
    const prevTs = Math.max(_parseClientTableTs(prevTbl.updatedAt), _parseClientTableTs(prevTbl.clearedAt), _parseClientTableTs(prevTbl.savedTime));
    const nextTs = Math.max(_parseClientTableTs(nextTbl.updatedAt), _parseClientTableTs(nextTbl.clearedAt), _parseClientTableTs(nextTbl.savedTime));
    const prevSess = _normalizeClientSessionId(prevTbl.tableSessionId) || _normalizeClientSessionId(prevTbl.orderId);
    const nextSess = _normalizeClientSessionId(nextTbl.tableSessionId) || _normalizeClientSessionId(nextTbl.orderId);
    const prevClearedSess = _normalizeClientSessionId(prevTbl.clearedSessionId) || _normalizeClientSessionId(prevTbl.lastOrderId);
    const nextClearedSess = _normalizeClientSessionId(nextTbl.clearedSessionId);

    if (prevIsReset && !nextIsReset) {
        if (nextSess && prevClearedSess && nextSess === prevClearedSess) return prevTbl;
        if (nextTs <= prevTs) return prevTbl;
        return nextTbl;
    }
    if (!prevIsReset && nextIsReset) {
        if (prevSess && nextClearedSess && prevSess !== nextClearedSess) return prevTbl;
        if (prevSess && nextClearedSess && prevSess === nextClearedSess) return nextTbl;
        const nextStatus = String(nextTbl.status || '').trim().toLowerCase();
        const nextHasClearSig = Boolean(nextTbl.lastOrderId || nextStatus === 'cleared' || nextStatus === 'billed');
        if (nextTs >= prevTs || nextHasClearSig) return nextTbl;
        return prevTbl;
    }
    return (prevTs > nextTs) ? prevTbl : nextTbl;
}

function _shouldAcceptPeerTableUpdate(prevTable, incomingTable) {
    if (!incomingTable || typeof incomingTable !== 'object' || Array.isArray(incomingTable)) return false;
    if (!prevTable || typeof prevTable !== 'object') return true;
    const prevItems = Array.isArray(prevTable.items) ? prevTable.items : [];
    const incItems = Array.isArray(incomingTable.items) ? incomingTable.items : [];
    const incIsReset = _isClientTableReset(incomingTable);
    const prevTs = Math.max(_parseClientTableTs(prevTable.updatedAt), _parseClientTableTs(prevTable.savedTime), _parseClientTableTs(prevTable.clearedAt));
    const incTs = Math.max(_parseClientTableTs(incomingTable.updatedAt), _parseClientTableTs(incomingTable.savedTime), _parseClientTableTs(incomingTable.clearedAt));

    if (prevItems.length > 0 && incIsReset) {
        const localSess = _normalizeClientSessionId(prevTable.tableSessionId) || _normalizeClientSessionId(prevTable.orderId);
        const incClearedSess = _normalizeClientSessionId(incomingTable.clearedSessionId);
        if (localSess && incClearedSess) return localSess === incClearedSess;
        return incTs > 0 && incTs >= prevTs;
    }
    if (prevItems.length === 0 && incIsReset) {
        if (incTs === 0 && (prevTs > 0 || prevTable.clearedSessionId || prevTable.lastOrderId)) {
            return false; // Never let untimestamped empty boot slot erase peer clearedAt / lastOrderId
        }
        return incTs >= prevTs;
    }
    if (prevItems.length === 0 && incItems.length > 0) {
        const incSess = _normalizeClientSessionId(incomingTable.tableSessionId) || _normalizeClientSessionId(incomingTable.orderId);
        const localClearedSess = _normalizeClientSessionId(prevTable.clearedSessionId);
        const localLastOrderId = _normalizeClientSessionId(prevTable.lastOrderId);
        if (incSess && ((localClearedSess && incSess === localClearedSess) || (localLastOrderId && incSess === localLastOrderId))) {
            return false;
        }
        const localClearedTs = _parseClientTableTs(prevTable.clearedAt);
        if (localClearedTs > 0) {
            const isDistinctNew = Boolean(incSess && (localClearedSess || localLastOrderId) && incSess !== localClearedSess && incSess !== localLastOrderId);
            if (isDistinctNew) return incTs > 0 && (incTs > localClearedTs || (localClearedTs - incTs) <= 600000);
            return incTs > localClearedTs;
        }
        return true;
    }
    if (prevTs > 0 && incTs > 0 && incTs < prevTs) return false;
    return true;
}

if (posMeshChannel) {
    posMeshChannel.onmessage = (event) => {
        const data = event?.data;
        if (!data || !data.type) return;
        if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) return;
        const activeStoreRaw = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        const normActiveMeshStore = String(activeStoreRaw || '').trim().toUpperCase();
        const normMsgMeshStore = String(data.storeCode || '').trim().toUpperCase();
        const isAuthMeshMode = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
        if (isAuthMeshMode) {
            if (!normActiveMeshStore || !normMsgMeshStore || normActiveMeshStore !== normMsgMeshStore) return;
        } else if (normActiveMeshStore && normMsgMeshStore && normActiveMeshStore !== normMsgMeshStore) {
            return;
        }
        if (data.type === 'READY_FOR_BILLING') {
            if (isBillingAlertEligibleRole()) {
                triggerBillingReadyAlert(data.tableNumber, data.tableName, data.staffName);
            }
        } else if (data.type === 'ITEM_ADDED') {
            if (isBillingAlertEligibleRole() && typeof triggerItemAddedAlert === 'function') {
                triggerItemAddedAlert(data.tableNumber, data.tableName, data.itemName, data.staffName, data.addonAddedAt);
            }
        } else if (data.type === 'TABLES_UPDATED' && data.tables && typeof data.tables === 'object' && !Array.isArray(data.tables)) {
            // Merge per-table key with session-aware LWW so stale peer tabs NEVER resurrect settled tables
            // or auto-clear newly dispatched KOT sessions!
            if (!tablesInfo || typeof tablesInfo !== 'object') tablesInfo = {};
            let anyPeerTableApplied = false;
            for (const [tId, tVal] of Object.entries(data.tables)) {
                if (!_isSafeClientTableId(tId)) continue;
                if (tVal && typeof tVal === 'object' && !Array.isArray(tVal)) {
                    const prevPeer = Object.prototype.hasOwnProperty.call(tablesInfo, tId) ? tablesInfo[tId] : undefined;
                    if (typeof _shouldAcceptPeerTableUpdate === 'function' && !_shouldAcceptPeerTableUpdate(prevPeer, tVal)) {
                        continue;
                    }
                    const nextTbl = _isClientTableReset(tVal)
                        ? {
                            ...tVal,
                            id: String(tId),
                            items: [],
                            status: (String(tVal.status || '').toLowerCase() === 'cleared' || String(tVal.status || '').toLowerCase() === 'available') ? 'empty' : (tVal.status || 'empty'),
                            occupied: false,
                            tableSessionId: null,
                            orderId: null,
                            clearedSessionId: _normalizeClientSessionId(tVal.clearedSessionId) ?? _normalizeClientSessionId(prevPeer?.tableSessionId) ?? _normalizeClientSessionId(prevPeer?.orderId) ?? _normalizeClientSessionId(prevPeer?.clearedSessionId) ?? null,
                            lastOrderId: tVal.lastOrderId ?? prevPeer?.lastOrderId ?? null,
                            clearedAt: tVal.clearedAt || prevPeer?.clearedAt || tVal.updatedAt || Date.now()
                        }
                        : { ...tVal, id: String(tId), clearedAt: null, clearedSessionId: null };
                    if (typeof hasUnprintedAddonItems === 'function' && !hasUnprintedAddonItems(nextTbl).hasAddon) {
                        nextTbl.addonAddedAt = null;
                        nextTbl.addonAddedBy = '';
                        nextTbl.lastAddonItemName = '';
                    }
                    tablesInfo[tId] = nextTbl;
                    anyPeerTableApplied = true;
                    if (typeof _lastPersistedTableState === 'object' && typeof _computeTableSyncHash === 'function') {
                        _lastPersistedTableState[tId] = {
                            hasItems: Array.isArray(nextTbl.items) && nextTbl.items.length > 0,
                            status: nextTbl.status || '',
                            hash: _computeTableSyncHash(nextTbl)
                        };
                    }
                }
            }
            if (!anyPeerTableApplied) return;
            window.tablesInfo = tablesInfo;
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_tables', tablesInfo);
            if (typeof scheduleUIUpdate === 'function') {
                scheduleUIUpdate({ tables: true });
            } else {
                if (typeof renderTables === 'function') renderTables();
                if (typeof syncTableUI === 'function') syncTableUI();
                if (typeof updateCartUI === 'function') updateCartUI();
                if (typeof renderTablesView === 'function') renderTablesView();
            }
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        } else if (data.type === 'TABLE_DELTA' && data.tableId !== undefined) {
            const tId = String(data.tableId);
            if (!_isSafeClientTableId(tId)) return;
            if (!data.tableData || typeof data.tableData !== 'object' || Array.isArray(data.tableData)) return;
            if (!tablesInfo || typeof tablesInfo !== 'object') tablesInfo = {};
            const prevDeltaPeer = Object.prototype.hasOwnProperty.call(tablesInfo, tId) ? tablesInfo[tId] : undefined;
            if (typeof _shouldAcceptPeerTableUpdate === 'function' && !_shouldAcceptPeerTableUpdate(prevDeltaPeer, data.tableData)) {
                return;
            }
            const nextDeltaTbl = _isClientTableReset(data.tableData)
                ? {
                    ...(prevDeltaPeer || {}),
                    ...data.tableData,
                    id: String(tId),
                    items: [],
                    status: (String(data.tableData.status || '').toLowerCase() === 'cleared' || String(data.tableData.status || '').toLowerCase() === 'available') ? 'empty' : (data.tableData.status || 'empty'),
                    occupied: false,
                    tableSessionId: null,
                    orderId: null,
                    clearedSessionId: _normalizeClientSessionId(data.tableData.clearedSessionId) ?? _normalizeClientSessionId(prevDeltaPeer?.tableSessionId) ?? _normalizeClientSessionId(prevDeltaPeer?.orderId) ?? _normalizeClientSessionId(prevDeltaPeer?.clearedSessionId) ?? null
                }
                : { ...(prevDeltaPeer || {}), ...data.tableData, id: String(tId), clearedAt: null, clearedSessionId: null };
            if (typeof hasUnprintedAddonItems === 'function' && !hasUnprintedAddonItems(nextDeltaTbl).hasAddon) {
                nextDeltaTbl.addonAddedAt = null;
                nextDeltaTbl.addonAddedBy = '';
                nextDeltaTbl.lastAddonItemName = '';
            }
            tablesInfo[tId] = nextDeltaTbl;
            window.tablesInfo = tablesInfo;
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_tables', tablesInfo);
            if (typeof renderTables === 'function') renderTables();
            if (typeof syncTableUI === 'function') syncTableUI();
            if (typeof updateCartUI === 'function') updateCartUI();
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
            if (typeof renderTablesView === 'function') renderTablesView();
            window.dispatchEvent(new CustomEvent('billnaw:table-status-changed', {
                detail: { tableId: tId, status: tablesInfo[tId]?.status, tableData: tablesInfo[tId] }
            }));
        } else if (data.type === 'MENU_UPDATED' && Array.isArray(data.menu)) {
            const activeMenuStore = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (window.myClientID || '');
            if (data.storeCode && activeMenuStore && String(data.storeCode).trim().toUpperCase() !== String(activeMenuStore).trim().toUpperCase()) {
                return;
            }
            const incomingVer = Number(data.version || 0);
            const localVer = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 0);
            if (incomingVer > 0 && localVer > 0 && incomingVer < localVer) {
                return; // Guard: Reject stale broadcast from an older tab or disconnected peer
            }
            if (Array.isArray(data.deletedIds) && typeof recordDeletedMenuItemId === 'function') {
                data.deletedIds.forEach(id => recordDeletedMenuItemId(id));
            }
            if (Array.isArray(data.deletedNames) && typeof recordDeletedMenuItemName === 'function') {
                data.deletedNames.forEach(name => recordDeletedMenuItemName(name));
            }
            if (incomingVer > 0) {
                localStorage.setItem('billnaw_menu_version', String(incomingVer));
                if (shopProfile) shopProfile.menuVersion = incomingVer;
                window.currentMenuVersion = incomingVer;
            }
            const deletedIdSet = new Set((typeof getDeletedMenuItemIds === 'function') ? getDeletedMenuItemIds().map(String) : []);
            const deletedNameSet = new Set((typeof getDeletedMenuItemNames === 'function') ? getDeletedMenuItemNames() : []);

            // Clear any stale local tombstones for items actively present in the incoming menu broadcast (only if newer or equal)
            if (incomingVer >= localVer) {
                data.menu.forEach(m => {
                    if (m && !m.isDeleted && m.isAvailable !== false) {
                        const mid = String(m.id || '').trim();
                        const mname = String(m.name || '').trim().toLowerCase();
                        if (mid && deletedIdSet.has(mid)) {
                            deletedIdSet.delete(mid);
                            if (typeof removeDeletedMenuItemId === 'function') removeDeletedMenuItemId(mid);
                        }
                        if (mname && deletedNameSet.has(mname)) {
                            deletedNameSet.delete(mname);
                            if (typeof removeDeletedMenuItemName === 'function') removeDeletedMenuItemName(mname);
                        }
                    }
                });
            }

            const localMenuMap = _buildLocalMenuItemMap(menuItems);
            menuItems = data.menu.filter(m => {
                if (!m) return false;
                if (m.id && deletedIdSet.has(String(m.id))) return false;
                if (m.name && deletedNameSet.has(String(m.name).trim().toLowerCase())) return false;
                if (m.isDeleted === true || (m.isAvailable === false && m.is_active === false && m.deletedAt)) return false;
                return true;
            }).map(m => _preserveLocalCustomDishImages(m, localMenuMap));
            window.menuItems = menuItems;
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_menu', menuItems);
            if (Array.isArray(data.categories) && data.categories.length > 0) {
                menuCategories = data.categories;
                window.menuCategories = menuCategories;
                if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_categories', menuCategories);
                if (typeof renderCategoryDropdown === 'function') renderCategoryDropdown();
                if (typeof renderCategoryFilters === 'function') renderCategoryFilters();
                if (typeof renderCategoryListUI === 'function') renderCategoryListUI();
            }
            if (typeof renderMenuUI === 'function') renderMenuUI();
            if (typeof renderMenuCatalogUI === 'function') renderMenuCatalogUI();
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
            if (window.culinaryInventory && typeof window.culinaryInventory.syncMenuItems === 'function') {
                window.culinaryInventory.syncMenuItems();
            }
        } else if (data.type === 'CATEGORIES_UPDATED' && Array.isArray(data.categories)) {
            const activeCatStore = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (window.myClientID || '');
            if (data.storeCode && activeCatStore && String(data.storeCode).trim().toUpperCase() !== String(activeCatStore).trim().toUpperCase()) {
                return;
            }
            const incomingCatVer = Number(data.version || 0);
            const localCatVer = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 0);
            if (incomingCatVer > 0 && localCatVer > 0 && incomingCatVer < localCatVer) {
                return; // Guard: Reject stale category broadcast
            }
            menuCategories = data.categories;
            window.menuCategories = menuCategories;
            if (incomingCatVer > 0) {
                localStorage.setItem('billnaw_menu_version', String(incomingCatVer));
                if (shopProfile) shopProfile.menuVersion = incomingCatVer;
                window.currentMenuVersion = incomingCatVer;
            }
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_categories', menuCategories);
            if (typeof renderCategoryDropdown === 'function') renderCategoryDropdown();
            if (typeof renderCategoryFilters === 'function') renderCategoryFilters();
            if (typeof renderCategoryListUI === 'function') renderCategoryListUI();
            if (typeof renderMenuUI === 'function') renderMenuUI();
        } else if (data.type === 'STAFF_UPDATED' && Array.isArray(data.staff)) {
            const activeSc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
            if (data.storeCode && activeSc && String(data.storeCode).trim().toUpperCase() !== String(activeSc).trim().toUpperCase()) {
                return;
            }
            if (Array.isArray(data.deletedStaffIds) && typeof recordDeletedStaffId === 'function') {
                data.deletedStaffIds.forEach(id => recordDeletedStaffId(id));
            }
            const activeStaff = (typeof window !== 'undefined' && window.currentStaff) || (typeof currentStaff !== 'undefined' ? currentStaff : null);
            if (activeStaff && activeStaff.role !== 'Admin') {
                const isDeleted = Array.isArray(data.deletedStaffIds) && data.deletedStaffIds.some(id => String(id) === String(activeStaff.id));
                const stillInList = data.staff.some(s => String(s.id) === String(activeStaff.id));
                if (isDeleted || !stillInList) {
                    try { localStorage.setItem('billnaw_session_revoked', 'true'); } catch (e) {}
                    if (typeof lockTerminalByRemote === 'function') {
                        lockTerminalByRemote({ staffId: activeStaff.id, status: 'REVOKED', reason: 'Staff profile removed by Admin' });
                    } else if (typeof logoutStaff === 'function') {
                        logoutStaff();
                    }
                }
            }
            staffList = data.staff;
            window.staffList = staffList;
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_staff', staffList);
            if (typeof renderLoginStaffPicker === 'function') renderLoginStaffPicker();
            if (typeof renderStaffManagementUI === 'function') renderStaffManagementUI();
        } else if (data.type === 'KOT_DISPATCHED' && data.kot) {
            const activeSc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
            if (data.storeCode && activeSc && String(data.storeCode).trim().toUpperCase() !== String(activeSc).trim().toUpperCase()) {
                return;
            }
            try {
                if (data.kotNo) {
                    const currentLast = parseInt(localStorage.getItem('billnaw_last_kot_no') || '0', 10);
                    if (data.kotNo > currentLast) {
                        localStorage.setItem('billnaw_last_kot_no', String(data.kotNo));
                        if (typeof shopProfile !== 'undefined' && shopProfile) shopProfile.lastKotNo = data.kotNo;
                    }
                }
                const rawKots = localStorage.getItem('billnaw_active_kots');
                const list = rawKots ? JSON.parse(rawKots) : [];
                const exists = list.some(k => k.kot_id === data.kot.kot_id);
                if (!exists) {
                    list.unshift(data.kot);
                    localStorage.setItem('billnaw_active_kots', JSON.stringify(list.slice(0, 100)));
                    window.dispatchEvent(new CustomEvent('billnaw:kot-created', { detail: { kot: data.kot } }));
                    if (typeof playKdsAudioChime === 'function') playKdsAudioChime();
                    if (window.kotUIInstance && typeof window.kotUIInstance.loadKots === 'function') {
                        window.kotUIInstance.loadKots();
                    }
                }
            } catch(e) {}
        } else if (data.type === 'HISTORY_UPDATED' && Array.isArray(data.history)) {
            const activeSc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
            if (data.storeCode && activeSc && String(data.storeCode).trim().toUpperCase() !== String(activeSc).trim().toUpperCase()) {
                return;
            }
            const histMap = new Map((orderHistory || []).map(o => [String(o.id || o.billNo || ''), o]));
            data.history.forEach(o => {
                if (o) {
                    const k = String(o.id || o.billNo || '');
                    if (!k) return;
                    const existing = histMap.get(k);
                    if (_shouldAcceptIncomingOrder(existing, o)) {
                        const mergedMeshOrder = (isOrderVoided(o) && existing)
                            ? { ...existing, ...o, status: 'VOID', void_audit: o.void_audit || existing.void_audit }
                            : { ...o };
                        histMap.set(k, _mergePeerOrderWhatsappMeta(mergedMeshOrder, existing));
                    } else if (existing) {
                        histMap.set(k, _mergePeerOrderWhatsappMeta(existing, o));
                    }
                }
            });
            orderHistory = Array.from(histMap.values()).sort((a,b) => (_getOrderSortTimestamp(b) - _getOrderSortTimestamp(a)));
            window.orderHistory = orderHistory;
            if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
            if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_history', orderHistory);
            if (typeof renderDashboardAnalytics === 'function') {
                const dashTab = document.getElementById('dashboard');
                if (dashTab && dashTab.classList.contains('active')) {
                    renderDashboardAnalytics();
                }
            }
        }
    };
}

// Helper: Persist highest seen bill number outside 10-day rolling cache so billNo never resets to startInvoiceNo
function recordHighestBillNumber(ordersOrNum) {
    try {
        let maxBill = Math.max(
            Number((typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_last_bill_no') : 0) || 0) || 0,
            Number((typeof shopProfile !== 'undefined' && shopProfile && shopProfile.lastBillNo) || 0) || 0
        );
        const MAX_REASONABLE_BILL_NO = 999999999;
        const extractNum = (val) => {
            if (typeof val === 'number') {
                const floored = Math.floor(val);
                return (Number.isSafeInteger(floored) && floored > 0 && floored <= MAX_REASONABLE_BILL_NO) ? floored : 0;
            }
            const str = String(val || '').trim();
            if (!str) return 0;
            const trailingMatch = str.match(/(\d+)$/);
            const rawDigits = trailingMatch ? trailingMatch[1] : str.replace(/\D/g, '');
            if (!rawDigits || rawDigits.length > 9) return 0;
            const parsed = parseInt(rawDigits, 10);
            return (Number.isSafeInteger(parsed) && parsed > 0 && parsed <= MAX_REASONABLE_BILL_NO) ? parsed : 0;
        };
        if (Array.isArray(ordersOrNum)) {
            for (let i = 0; i < ordersOrNum.length; i++) {
                const o = ordersOrNum[i];
                if (!o) continue;
                const n = extractNum(o.billNo ?? o.bill_no);
                if (n > maxBill) maxBill = n;
            }
        } else if (ordersOrNum && typeof ordersOrNum === 'object') {
            const n = extractNum(ordersOrNum.billNo ?? ordersOrNum.bill_no);
            if (n > maxBill) maxBill = n;
        } else if (ordersOrNum !== undefined && ordersOrNum !== null) {
            const n = extractNum(ordersOrNum);
            if (n > maxBill) maxBill = n;
        }
        if (maxBill > 0) {
            if (typeof localStorage !== 'undefined') localStorage.setItem('billnaw_last_bill_no', String(maxBill));
            if (typeof shopProfile !== 'undefined' && shopProfile) shopProfile.lastBillNo = maxBill;
        }
        return maxBill;
    } catch (_) {
        return 0;
    }
}
window.recordHighestBillNumber = recordHighestBillNumber;

function _isRecordWithinRetentionDays(record, cutoffMs, kind = 'order') {
    if (!record || typeof record !== 'object') return false;
    if (kind === 'order') {
        if (record._isCloudArchive === true) return true;
        const rawDate = record.filterDate || record.created_at || (record.date ? String(record.date).split(',')[0].trim() : null) || record.id;
        const itemTime = typeof rawDate === 'number' ? rawDate : new Date(rawDate).getTime();
        return !isNaN(itemTime) && itemTime >= cutoffMs;
    }
    const expDate = record.filterDate || record.date || record.id;
    const expTime = typeof expDate === 'number' ? expDate : new Date(expDate).getTime();
    return !isNaN(expTime) && expTime >= cutoffMs;
}

// Strict 10-Day Rolling Cache Eviction
async function pruneClientTransactionalCache(retentionDays = 10) {
    const cutoffMs = Date.now() - (retentionDays * 24 * 60 * 60 * 1000);
    const cutoffISO = new Date(cutoffMs).toISOString().slice(0, 10);

    // 1. Prune in-memory and IDB orderHistory (preserving highest billNo & explicitly loaded cloud archive pages)
    let initialCount = Array.isArray(window.orderHistory) ? window.orderHistory.length : 0;
    if (initialCount > 0) {
        recordHighestBillNumber(window.orderHistory);
        window.orderHistory = window.orderHistory.filter(order => _isRecordWithinRetentionDays(order, cutoffMs, 'order'));
        orderHistory = window.orderHistory;
        if (typeof idb !== 'undefined' && idb.set) {
            await idb.set('cafe_history', window.orderHistory);
        }
    }
    const remainingOrders = window.orderHistory ? window.orderHistory.length : 0;
    const evictedOrders = initialCount - remainingOrders;

    // 2. Prune dailyExpenses
    let initialExpCount = Array.isArray(window.dailyExpenses) ? window.dailyExpenses.length : 0;
    if (initialExpCount > 0) {
        window.dailyExpenses = window.dailyExpenses.filter(exp => _isRecordWithinRetentionDays(exp, cutoffMs, 'expense'));
        dailyExpenses = window.dailyExpenses;
        if (typeof idb !== 'undefined' && idb.set) {
            await idb.set('cafe_expenses', window.dailyExpenses);
        }
    }
    const evictedExpenses = initialExpCount - (window.dailyExpenses ? window.dailyExpenses.length : 0);

    // 3. Prune localStorage pos_order_history
    if (typeof localStorage !== 'undefined') {
        try {
            const rawLocal = localStorage.getItem('pos_order_history');
            if (rawLocal) {
                const localHist = JSON.parse(rawLocal);
                if (Array.isArray(localHist)) {
                    const filteredLocal = localHist.filter(inv => {
                        const t = new Date(inv.created_at || inv.settled_at || inv.date || inv.id).getTime();
                        return !isNaN(t) && t >= cutoffMs;
                    });
                    localStorage.setItem('pos_order_history', JSON.stringify(filteredLocal));
                }
            }
        } catch (e) {
            console.warn('[CacheEviction] localStorage pruning note:', e.message);
        }
    }

    if (evictedOrders > 0 || evictedExpenses > 0) {
        console.info(`[CacheEviction] Enforced ${retentionDays}-day retention ceiling: evicted ${evictedOrders} orders and ${evictedExpenses} expenses older than ${cutoffISO}.`);
    }

    return {
        evictedOrders,
        evictedExpenses,
        remainingOrders
    };
}
window.pruneClientTransactionalCache = pruneClientTransactionalCache;

// Hourly Background Timer for Rolling Cache Eviction
if (typeof setInterval === 'function') {
    setInterval(() => {
        pruneClientTransactionalCache(10).catch(() => {});
    }, 60 * 60 * 1000);
}

// Cloud Sync Status UI
function setCloudSyncStatus(status, text) {
    const topBadge = document.getElementById('cloudSyncBadge');
    const settingsBadge = document.getElementById('settingsSyncStatusBadge');
    const lastSyncEl = document.getElementById('settingsLastSyncTime');

    const labelText = (status === 'syncing' ? '🔄 ' : status === 'offline' ? '🟡 ' : '🟢 ') + (text || 'Cloud Synced');
    const clsName = 'sync-badge ' + (status === 'syncing' ? 'syncing' : status === 'offline' ? 'offline' : '');

    if (topBadge) {
        topBadge.className = clsName;
        topBadge.innerText = labelText;
    }
    if (settingsBadge) {
        settingsBadge.className = clsName;
        settingsBadge.innerText = labelText;
    }
    if (lastSyncEl && lastCloudSyncTime) {
        lastSyncEl.innerText = new Date(lastCloudSyncTime).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
    }
}
window.setCloudSyncStatus = setCloudSyncStatus;

// ============================================================================
// 💎 Subscription Management & Real-Time Client Enforcement (Milestone 1)
// ============================================================================

let currentSubscriptionState = null;

function isSubscriptionPaused() {
    const status = (window.currentSubscriptionState && window.currentSubscriptionState.status) ||
                   (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_subscription_status') : null) ||
                   'ACTIVE';
    return String(status).replace(/["']/g, '').trim().toUpperCase() === 'PAUSED';
}
window.isSubscriptionPaused = isSubscriptionPaused;

function isSubscriptionRevoked() {
    const status = (window.currentSubscriptionState && window.currentSubscriptionState.status) ||
                   (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_subscription_status') : null) ||
                   'ACTIVE';
    return String(status).replace(/["']/g, '').trim().toUpperCase() === 'REVOKED';
}
window.isSubscriptionRevoked = isSubscriptionRevoked;

function applySubscriptionStatus(subscription) {
    if (!subscription || typeof subscription !== 'object') {
        subscription = {
            status: 'ACTIVE',
            plan: 'billnaw Pro',
            isFree: true
        };
    }

    const rawStatus = String(subscription.status || 'ACTIVE').replace(/["']/g, '').trim().toUpperCase();
    if (subscription.plan) subscription.plan = String(subscription.plan).replace(/^["']|["']$/g, '').trim();
    if (subscription.tier) subscription.tier = String(subscription.tier).replace(/^["']|["']$/g, '').trim();
    if (subscription.statusReason) subscription.statusReason = String(subscription.statusReason).replace(/^["']|["']$/g, '').trim();
    if (subscription.validUntil) subscription.validUntil = String(subscription.validUntil).replace(/^["']|["']$/g, '').trim();
    currentSubscriptionState = { ...subscription, status: rawStatus };
    window.currentSubscriptionState = currentSubscriptionState;

    try {
        if (typeof localStorage !== 'undefined') {
            localStorage.setItem('billnaw_subscription_status', rawStatus);
            localStorage.setItem('billnaw_subscription_record', JSON.stringify(currentSubscriptionState));
        }
    } catch (e) {}

    const pausedBanner = document.getElementById('subscriptionPausedBanner');
    const revokedOverlay = document.getElementById('subscriptionRevokedOverlay');
    const desktopCheckoutBtn = document.getElementById('desktopCheckoutBtn');
    const floatingCartRight = document.querySelector('#floatingCart .sc-right');
    const checkoutModalPayBtn = document.querySelector('#checkoutModal .btn-success');
    const settingsSubTitle = document.getElementById('settingsSubscriptionSubtitle');

    if (rawStatus === 'ACTIVE' || rawStatus === 'RESUMED') {
        // 1. Hide restriction banners and overlays
        if (pausedBanner) pausedBanner.style.display = 'none';
        if (revokedOverlay) revokedOverlay.style.display = 'none';

        // 2. Re-enable checkout and ordering buttons
        if (desktopCheckoutBtn) {
            desktopCheckoutBtn.disabled = false;
            desktopCheckoutBtn.removeAttribute('title');
        }
        if (floatingCartRight) {
            floatingCartRight.disabled = false;
            floatingCartRight.removeAttribute('title');
        }
        if (checkoutModalPayBtn) {
            checkoutModalPayBtn.disabled = false;
        }

        // 3. Update Settings Subtitle
        if (settingsSubTitle) {
            settingsSubTitle.innerText = `${subscription.plan || 'Pro Plan'} Active • Free Tier`;
        }

        if (typeof updateCartUI === 'function') {
            try { updateCartUI(); } catch (e) {}
        }

    } else if (rawStatus === 'PAUSED') {
        // 1. Show persistent amber banner
        if (pausedBanner) pausedBanner.style.display = 'flex';
        if (revokedOverlay) revokedOverlay.style.display = 'none';

        // 2. Disable checkout and ordering buttons
        if (desktopCheckoutBtn) {
            desktopCheckoutBtn.disabled = true;
            desktopCheckoutBtn.title = 'Subscription Paused - Contact Admin';
        }
        if (floatingCartRight) {
            floatingCartRight.disabled = true;
            floatingCartRight.title = 'Subscription Paused - Contact Admin';
        }
        if (checkoutModalPayBtn) {
            checkoutModalPayBtn.disabled = true;
        }

        // Dismiss checkout modal if currently open
        const cModal = document.getElementById('checkoutModal');
        if (cModal && cModal.style.display !== 'none') {
            cModal.style.display = 'none';
        }

        // 3. Update Settings Subtitle
        if (settingsSubTitle) {
            settingsSubTitle.innerText = 'Subscription Paused • Contact Admin';
        }

        if (typeof showToast === 'function') {
            showToast("⚠️ Subscription paused. Checkout is disabled.", "warning");
        }

    } else if (rawStatus === 'REVOKED') {
        // 1. Dismiss any open modals except the revoked overlay
        document.querySelectorAll('.modal-overlay').forEach(modal => {
            if (modal.id !== 'subscriptionRevokedOverlay') {
                modal.style.display = 'none';
            }
        });

        // 2. Show full-screen lockout overlay
        if (revokedOverlay) {
            revokedOverlay.style.display = 'flex';
            const emailDisp = document.getElementById('revokedShopEmailDisplay');
            if (emailDisp) {
                emailDisp.innerText = subscription.shopEmail || (window.shopProfile && window.shopProfile.email) || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_shop_email') : '') || 'N/A';
            }
            const storeDisp = document.getElementById('revokedStoreCodeDisplay');
            if (storeDisp) {
                storeDisp.innerText = subscription.shopId || (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : '') || 'N/A';
            }
            const reasonDisp = document.getElementById('subscriptionRevokedReason');
            if (reasonDisp && subscription.statusReason) {
                reasonDisp.innerText = subscription.statusReason;
            }
        }
        if (pausedBanner) pausedBanner.style.display = 'none';

        // 3. Lock POS session & purge active staff
        if (typeof clearCart === 'function') {
            try { clearCart(); } catch (e) {}
        }
        window.cart = [];
        window.currentStaff = null;
        window.currentRole = null;
        try {
            if (typeof localStorage !== 'undefined') {
                localStorage.removeItem('billnaw_active_staff');
                localStorage.removeItem('billnaw_current_session_id');
                localStorage.setItem('billnaw_terminal_locked', 'true');
            }
            if (typeof sessionStorage !== 'undefined') {
                sessionStorage.removeItem('billnaw_active_staff');
            }
        } catch (e) {}
        isTerminalLocked = true;
        window.isTerminalLocked = true;
        if (typeof stopSessionHeartbeat === 'function') {
            try { stopSessionHeartbeat(); } catch (e) {}
        }
        if (typeof updateStaffTopbarDisplay === 'function') {
            try { updateStaffTopbarDisplay(); } catch (e) {}
        }

        // 4. Disconnect ALL operational & realtime listeners cleanly on REVOKED
        if (typeof detachFirestoreListener === 'function') {
            try { detachFirestoreListener(); } catch (e) {}
        } else {
            if (typeof firestoreSessionsUnsubscribe === 'function') {
                try { firestoreSessionsUnsubscribe(); } catch (e) {}
                firestoreSessionsUnsubscribe = null;
            }
            if (typeof firestoreInvoicesUnsubscribe === 'function') {
                try { firestoreInvoicesUnsubscribe(); } catch (e) {}
                firestoreInvoicesUnsubscribe = null;
            }
        }

        if (typeof setCloudSyncStatus === 'function') {
            setCloudSyncStatus('offline', 'Subscription Revoked');
        }

        if (settingsSubTitle) {
            settingsSubTitle.innerText = 'Subscription Revoked • Contact Admin';
        }
    }

    // 5. Dispatch decoupled DOM event for modular listeners
    if (typeof window !== 'undefined' && window.dispatchEvent) {
        window.dispatchEvent(new CustomEvent('billnaw:subscription-updated', {
            detail: { subscription: currentSubscriptionState, status: rawStatus }
        }));
    }
}
window.applySubscriptionStatus = applySubscriptionStatus;

async function checkSubscriptionStatusNow() {
    const email = (window.shopProfile && window.shopProfile.email) ||
                  (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_shop_email') || localStorage.getItem('ownerEmail')) : '') ||
                  '';
    const storeCode = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                      (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_store_code') : '') ||
                      '';
    try {
        const query = new URLSearchParams();
        if (email) query.set('email', email);
        if (storeCode) query.set('shopId', storeCode);
        const res = await fetch(`/api/subscription/status?${query.toString()}`);
        if (res.ok) {
            const data = await res.json();
            if (data.success && data.subscription) {
                applySubscriptionStatus(data.subscription);
                if (typeof showToast === 'function') {
                    showToast(`Subscription status: ${data.subscription.status}`, 'info');
                }
                return;
            }
        }
        if (typeof showToast === 'function') {
            showToast('Unable to reach subscription service. Please verify internet connection.', 'error');
        }
    } catch (err) {
        if (typeof showToast === 'function') {
            showToast('Network error while checking subscription status.', 'error');
        }
    }
}
window.checkSubscriptionStatusNow = checkSubscriptionStatusNow;

// Capture-phase listener to disable checkout actions when subscription is paused or revoked
if (typeof document !== 'undefined') {
    document.addEventListener('click', function(e) {
        if (isSubscriptionPaused()) {
            const target = e.target.closest('#desktopCheckoutBtn, #floatingCart .sc-right, #checkoutModal .btn-success, #btnPlaceOrder');
            if (target) {
                e.preventDefault();
                e.stopPropagation();
                if (typeof showToast === 'function') {
                    showToast("⚠️ Subscription paused. Checkout is disabled - please contact admin.", "warning");
                }
            }
        } else if (isSubscriptionRevoked()) {
            const target = e.target.closest('#desktopCheckoutBtn, #floatingCart .sc-right, #checkoutModal .btn-success, #btnPlaceOrder');
            if (target) {
                e.preventDefault();
                e.stopPropagation();
            }
        }
    }, true);
}

// Firestore Sync Integration
let _lastPersistedTableState = {};

function _setLocalStorageIfChanged(key, value) {
    if (typeof localStorage === 'undefined') return true;
    const strVal = String(value);
    try {
        if (localStorage.getItem(key) === strVal) return false;
        localStorage.setItem(key, strVal);
        return true;
    } catch (e) {
        // On QuotaExceededError or restricted storage, return true so IndexedDB fallback still persists
        return true;
    }
}

function _mergePeerOrderWhatsappMeta(target, source) {
    if (!target || typeof target !== 'object') return target;
    if (!source || typeof source !== 'object') return target;
    if (isOrderVoided(target)) return target;
    let changed = false;
    const next = { ...target };
    const maxTs = Date.now() + 86400000;
    const srcSharedAt = Number(source.whatsappSharedAt);
    const tgtSharedAt = Number(next.whatsappSharedAt || 0);
    const hasNewerShare = Number.isFinite(srcSharedAt) && srcSharedAt > tgtSharedAt && srcSharedAt <= maxTs;

    if (typeof source.customerPhone === 'string' && source.customerPhone.trim()) {
        let digits = source.customerPhone.replace(/\D/g, '');
        if (digits.length === 11 && digits.startsWith('0')) digits = digits.slice(1);
        if (digits.length === 10) digits = `91${digits}`;
        const existingDigits = String(next.customerPhone || '').replace(/\D/g, '');
        if (digits.length >= 10 && digits.length <= 15 && digits !== existingDigits && (!existingDigits || hasNewerShare)) {
            next.customerPhone = digits;
            changed = true;
        }
    }
    if (hasNewerShare) {
        next.whatsappSharedAt = srcSharedAt;
        changed = true;
    }
    const srcCount = Number(source.whatsappShareCount);
    const tgtCount = Number(next.whatsappShareCount || 0);
    if (Number.isFinite(srcCount) && srcCount > tgtCount && srcCount <= 10000) {
        next.whatsappShareCount = Math.floor(srcCount);
        changed = true;
    }
    return changed ? next : target;
}

function handleRemoteFirestoreUpdate(data) {
    if (!data || typeof data !== 'object') return;
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) return;
    if (data.storeCode && typeof getActiveStoreIdentifier === 'function') {
        const activeId = getActiveStoreIdentifier();
        if (activeId && String(data.storeCode).trim().toUpperCase() !== String(activeId).trim().toUpperCase()) {
            return;
        }
    }
    console.log("⚡ Received Firestore live store snapshot for:", myClientID);

    // Track which store domains actually arrived/changed so UI only re-renders affected active views once
    const _changed = {
        profile: false,
        staff: false,
        menu: false,
        categories: false,
        customers: false,
        tables: false,
        history: false,
        expenses: false,
        khata: false,
        kots: false
    };

    // 💎 Handle Subscription State Transitions (Milestone 1)
    if (data.subscription && typeof data.subscription === 'object') {
        applySubscriptionStatus(data.subscription);
    } else if (!currentSubscriptionState) {
        let storedSubStatus = '';
        let storedSubRecord = null;
        try {
            if (typeof localStorage !== 'undefined') {
                storedSubStatus = String(localStorage.getItem('billnaw_subscription_status') || '').trim().toUpperCase();
                const rawRec = localStorage.getItem('billnaw_subscription_record');
                if (rawRec) storedSubRecord = JSON.parse(rawRec);
            }
        } catch (_) {}
        if (storedSubStatus === 'REVOKED' || storedSubStatus === 'PAUSED') {
            const preserved = (storedSubRecord && typeof storedSubRecord === 'object')
                ? { ...storedSubRecord, status: storedSubStatus }
                : { status: storedSubStatus, plan: 'billnaw Pro' };
            applySubscriptionStatus(preserved);
        } else {
            applySubscriptionStatus({ status: 'ACTIVE', plan: 'billnaw Pro', isFree: true });
        }
    }

    const incomingProfile = (data.profile && typeof data.profile === 'object') ? data.profile : {};
    if (data.profile || data.upiId || data.logo || data.name || data.qrMode) {
        const existingPinHash = shopProfile?.adminPinHash || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_admin_pin_hash') : '') || '';
        const existingSaltedPinHash = shopProfile?.adminSaltedPinHash || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_admin_salted_pin_hash') : '') || '';
        const existingPinSalt = shopProfile?.adminPinSalt || (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_admin_pin_salt') : '') || '';
        const existingLogo = shopProfile?.logo || localStorage.getItem('billnaw_shop_logo');
        const existingUpi = shopProfile?.upiId || localStorage.getItem('billnaw_shop_upi_id');
        const existingShowQr = (shopProfile?.showQr !== undefined) ? shopProfile.showQr : (localStorage.getItem('billnaw_shop_show_qr') === 'true');
        const existingQrMode = shopProfile?.qrMode || localStorage.getItem('billnaw_shop_qr_mode') || '';
        const existingName = (shopProfile?.name && shopProfile.name !== 'billnaw' && shopProfile.name !== 'My Cafe') 
            ? shopProfile.name 
            : (localStorage.getItem('billnaw_shop_name') && localStorage.getItem('billnaw_shop_name') !== 'billnaw' && localStorage.getItem('billnaw_shop_name') !== 'My Cafe' ? localStorage.getItem('billnaw_shop_name') : null);
        const existingTableCount = parseInt(shopProfile?.tableCount || localStorage.getItem('billnaw_table_count') || 0, 10);
        const incomingTableCount = parseInt(incomingProfile.tableCount || 0, 10);
        let highestOccupiedTable = 0;
        if (typeof tablesInfo === 'object' && tablesInfo) {
            Object.keys(tablesInfo).forEach(k => {
                const n = parseInt(k, 10);
                if (!isNaN(n) && tablesInfo[n]?.items?.length > 0 && n > highestOccupiedTable) {
                    highestOccupiedTable = n;
                }
            });
        }

        shopProfile = { ...shopProfile, ...incomingProfile };
        if (incomingProfile.clearLogo === true) {
            shopProfile.logo = '';
            try { localStorage.removeItem('billnaw_shop_logo'); } catch (_) {}
            try { if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_logo', ''); } catch (_) {}
        } else if (data.logo && !shopProfile.logo) {
            shopProfile.logo = data.logo;
        }
        if (incomingProfile.clearUpiId === true) {
            shopProfile.upiId = '';
            try { localStorage.removeItem('billnaw_shop_upi_id'); } catch (_) {}
            try { if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_upi_id', ''); } catch (_) {}
        } else if (data.upiId && !shopProfile.upiId) {
            shopProfile.upiId = data.upiId;
        }
        if (data.showQr !== undefined && shopProfile.showQr === undefined) shopProfile.showQr = Boolean(data.showQr);
        if (incomingProfile.qrMode !== undefined && incomingProfile.qrMode !== null && incomingProfile.qrMode !== '') {
            shopProfile.qrMode = (String(incomingProfile.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
        } else if (data.qrMode && !shopProfile.qrMode) {
            shopProfile.qrMode = (String(data.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
        }
        const resolvedTableCount = incomingTableCount > 0 ? incomingTableCount : (existingTableCount > 0 ? existingTableCount : 5);
        shopProfile.tableCount = Math.max(resolvedTableCount, highestOccupiedTable);
        if (!shopProfile.logo && existingLogo && incomingProfile.clearLogo !== true) shopProfile.logo = existingLogo;
        if (!shopProfile.upiId && existingUpi && incomingProfile.clearUpiId !== true) shopProfile.upiId = existingUpi;
        if (shopProfile.showQr === undefined && existingShowQr !== undefined) shopProfile.showQr = existingShowQr;
        if (!shopProfile.qrMode) {
            shopProfile.qrMode = (String(existingQrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
        } else {
            shopProfile.qrMode = (String(shopProfile.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
        }
        if (existingName && (!shopProfile.name || shopProfile.name === 'My Cafe' || shopProfile.name === 'billnaw')) {
            shopProfile.name = existingName;
        }
        if (!shopProfile.adminPinHash && existingPinHash) {
            shopProfile.adminPinHash = existingPinHash;
        } else if (!shopProfile.adminPinHash) {
            shopProfile.adminPinHash = '';
        }
        if (!shopProfile.adminSaltedPinHash && existingSaltedPinHash) {
            shopProfile.adminSaltedPinHash = existingSaltedPinHash;
        }
        if (!shopProfile.adminPinSalt && existingPinSalt) {
            shopProfile.adminPinSalt = existingPinSalt;
        }
        if (!shopProfile.startInvoiceNo) shopProfile.startInvoiceNo = 1001;
        window.shopProfile = shopProfile;
        _changed.profile = true;
        if ((incomingProfile.culinaryEnabled !== undefined || incomingProfile.culinaryHasRecipes !== undefined || incomingProfile.culinaryVersion !== undefined) &&
            typeof window !== 'undefined' && window.culinaryInventory && typeof window.culinaryInventory.onRemoteProfileMeta === 'function') {
            try { window.culinaryInventory.onRemoteProfileMeta(shopProfile); } catch (_) {}
        }
        try {
            const profileJson = JSON.stringify(shopProfile);
            if (_setLocalStorageIfChanged('billnaw_store_profile', profileJson)) {
                idb.set('cafe_profile', shopProfile);
                if (shopProfile.logo) idb.set('cafe_logo', shopProfile.logo);
                if (shopProfile.upiId) idb.set('cafe_upi_id', shopProfile.upiId);
            }
            if (shopProfile.name) _setLocalStorageIfChanged('billnaw_shop_name', shopProfile.name);
            if (shopProfile.phone) _setLocalStorageIfChanged('billnaw_shop_phone', shopProfile.phone);
            if (shopProfile.address) _setLocalStorageIfChanged('billnaw_shop_address', shopProfile.address);
            if (shopProfile.fssai) _setLocalStorageIfChanged('billnaw_shop_fssai', shopProfile.fssai);
            if (shopProfile.gstin) _setLocalStorageIfChanged('billnaw_shop_gstin', shopProfile.gstin);
            if (shopProfile.upiId) _setLocalStorageIfChanged('billnaw_shop_upi_id', shopProfile.upiId);
            if (shopProfile.logo && shopProfile.logo.length < 2000000) _setLocalStorageIfChanged('billnaw_shop_logo', shopProfile.logo);
            if (shopProfile.adminPinHash) _setLocalStorageIfChanged('billnaw_admin_pin_hash', shopProfile.adminPinHash);
            if (shopProfile.adminSaltedPinHash) _setLocalStorageIfChanged('billnaw_admin_salted_pin_hash', shopProfile.adminSaltedPinHash);
            if (shopProfile.adminPinSalt) _setLocalStorageIfChanged('billnaw_admin_pin_salt', shopProfile.adminPinSalt);
            _setLocalStorageIfChanged('billnaw_shop_show_qr', shopProfile.showQr ? 'true' : 'false');
            _setLocalStorageIfChanged('billnaw_shop_qr_mode', shopProfile.qrMode === 'normal' ? 'normal' : 'dynamic');
            _setLocalStorageIfChanged('billnaw_gst_mode', shopProfile.gstMode || 'inclusive');
            _setLocalStorageIfChanged('billnaw_default_gst_rate', String(shopProfile.defaultGstRate || 5));
        } catch(e) {}
    }
    if (Array.isArray(data.staff) && data.staff.length > 0) {
        const deletedStaffSet = new Set([
            ...((typeof getDeletedStaffIds === 'function') ? getDeletedStaffIds().map(String) : []),
            ...(Array.isArray(data.deletedStaffIds) ? data.deletedStaffIds.map(String) : [])
        ]);
        if (Array.isArray(data.deletedStaffIds) && typeof recordDeletedStaffId === 'function') {
            data.deletedStaffIds.forEach(id => recordDeletedStaffId(id));
        }

        const cleanRemoteStaff = data.staff.filter(s => s && s.id && !deletedStaffSet.has(String(s.id)));

        const activeStaff = (typeof window !== 'undefined' && window.currentStaff) || (typeof currentStaff !== 'undefined' ? currentStaff : null);
        if (activeStaff && activeStaff.role !== 'Admin') {
            const stillExists = cleanRemoteStaff.some(s => String(s.id) === String(activeStaff.id));
            if (!stillExists) {
                try { localStorage.setItem('billnaw_session_revoked', 'true'); } catch (e) {}
                if (typeof lockTerminalByRemote === 'function') {
                    lockTerminalByRemote({ staffId: activeStaff.id, status: 'REVOKED', reason: 'Staff profile removed by Admin' });
                } else if (typeof logoutStaff === 'function') {
                    logoutStaff();
                }
            }
        }

        // Authoritative Cloud Isolation: Remote Firestore is the single source of truth for the active tenant's staff roster.
        // Auto-derive canonical permissions & allowedTabs for existing shops that only store { id, name, role },
        // while preserving locally-cached offline-fallback PIN hashes/salts when remote payloads omit them.
        const prevStaffById = new Map();
        const _seedPrevStaff = (arr) => {
            if (!Array.isArray(arr)) return;
            arr.forEach(m => {
                if (!m || typeof m !== 'object') return;
                const k = (m.id !== undefined && m.id !== null) ? String(m.id) : ((m.staffId !== undefined && m.staffId !== null) ? String(m.staffId) : '');
                if (k && !prevStaffById.has(k)) prevStaffById.set(k, m);
            });
        };
        _seedPrevStaff(typeof staffList !== 'undefined' ? staffList : null);
        try {
            if (typeof localStorage !== 'undefined') {
                const rawLsStaff = localStorage.getItem('billnaw_store_staff');
                if (rawLsStaff) _seedPrevStaff(JSON.parse(rawLsStaff));
            }
        } catch (_) {}

        staffList = cleanRemoteStaff.map(s => {
            const sIdKey = s && (s.id !== undefined && s.id !== null ? String(s.id) : (s.staffId !== undefined && s.staffId !== null ? String(s.staffId) : ''));
            const prevLocal = sIdKey ? prevStaffById.get(sIdKey) : null;
            const mergedMember = { ...s };
            if (prevLocal && mergedMember.hasPin !== false) {
                const incHash = mergedMember.pin_hash || mergedMember.pinHash;
                const incSalt = mergedMember.pin_salt || mergedMember.pinSalt;
                const locHash = prevLocal.pin_hash || prevLocal.pinHash;
                const locSalt = prevLocal.pin_salt || prevLocal.pinSalt;
                if (!incHash && locHash) {
                    mergedMember.pin_hash = locHash;
                    mergedMember.pinHash = locHash;
                }
                if (!incSalt && locSalt) {
                    mergedMember.pin_salt = locSalt;
                    mergedMember.pinSalt = locSalt;
                }
            }
            if (typeof buildStaffAccessProfile === 'function') {
                const access = buildStaffAccessProfile(mergedMember);
                return { ...mergedMember, role: access.role, permissions: access.permissions, allowedTabs: access.allowedTabs };
            }
            return mergedMember;
        });
        window.staffList = staffList;
        _changed.staff = true;
        try {
            if (_setLocalStorageIfChanged('billnaw_store_staff', JSON.stringify(staffList))) {
                idb.set('cafe_staff', staffList);
            }
            const adminMember = staffList.find(s => s.role === 'Admin');
            if (adminMember && (adminMember.pin_hash || adminMember.pinHash)) {
                const aHash = adminMember.pin_hash || adminMember.pinHash;
                if (!shopProfile.adminPinHash) {
                    shopProfile.adminPinHash = aHash;
                    _setLocalStorageIfChanged('billnaw_admin_pin_hash', aHash);
                    if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_profile', shopProfile);
                }
            }
            // Live Firebase Role/Permission Refresh: if active staff's role or permissions changed in Firebase, update local cache & UI immediately
            if (activeStaff && activeStaff.id !== undefined) {
                const latestSelf = staffList.find(s => String(s.id) === String(activeStaff.id));
                if (latestSelf) {
                    const inactiveSet = new Set(['inactive', 'suspended', 'disabled', 'revoked']);
                    const isSelfInactive = inactiveSet.has(String(latestSelf.status || '').trim().toLowerCase());
                    const isSelfAdmin = (typeof normalizeRole === 'function' ? normalizeRole(latestSelf.role) : String(latestSelf.role || '')) === 'Admin';
                    if (isSelfInactive && !isSelfAdmin) {
                        if (typeof clearSignedStaffTokens === 'function') {
                            clearSignedStaffTokens('all');
                        } else {
                            try {
                                localStorage.removeItem('billnaw_staff_token');
                                sessionStorage.removeItem('billnaw_staff_token');
                                sessionStorage.removeItem('billnaw_elevated_staff_token');
                            } catch (_) {}
                        }
                        if (typeof lockTerminalByRemote === 'function') {
                            lockTerminalByRemote({ staffId: activeStaff.id, status: 'REVOKED', reason: 'Staff account deactivated' });
                        }
                    } else if (typeof cacheStaffAccessProfile === 'function') {
                        const prevRoleStr = typeof normalizeRole === 'function' ? normalizeRole(activeStaff.role) : String(activeStaff.role || '');
                        const nextAccess = cacheStaffAccessProfile(latestSelf);
                        if (typeof currentStaff !== 'undefined' && currentStaff && String(currentStaff.id) === String(latestSelf.id)) {
                            currentStaff.role = nextAccess.role;
                            window.currentStaff = currentStaff;
                            try { localStorage.setItem('billnaw_active_staff', JSON.stringify(currentStaff)); } catch (_) {}
                        }
                        if (prevRoleStr !== String(nextAccess.role)) {
                            // Role changed remotely (e.g. Cashier -> Floor Server): drop stale signed staff JWT immediately
                            if (typeof clearSignedStaffTokens === 'function') {
                                clearSignedStaffTokens('all');
                            } else {
                                try {
                                    localStorage.removeItem('billnaw_staff_token');
                                    sessionStorage.removeItem('billnaw_staff_token');
                                    sessionStorage.removeItem('billnaw_elevated_staff_token');
                                } catch (_) {}
                            }
                        }
                        // Always re-apply station profile & permissions after cloud staff hydration (heals post-update reload)
                        if (typeof applyStationProfileRestrictions === 'function') applyStationProfileRestrictions();
                        if (typeof enforcePermissions === 'function') enforcePermissions();
                    }
                }
            }
        } catch(e) {}
    }
    if (Array.isArray(data.menu)) {
        const incomingMenuVersion = Number(data.menuVersion || (data.menuMeta && data.menuMeta.version) || 0);
        const localMenuVersion = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 0);

        // Prepare comprehensive tombstones (both ID and normalized item name)
        const localDeletedIds = (typeof getDeletedMenuItemIds === 'function') ? getDeletedMenuItemIds().map(String) : [];
        const remoteDeletedIds = Array.isArray(data.deletedMenuIds) ? data.deletedMenuIds.map(String) : [];
        const deletedIdSet = new Set([...localDeletedIds, ...remoteDeletedIds]);

        const localDeletedNames = (typeof getDeletedMenuItemNames === 'function') ? getDeletedMenuItemNames() : [];
        const remoteDeletedNames = Array.isArray(data.deletedMenuNames) ? data.deletedMenuNames.map(n => String(n).trim().toLowerCase()) : [];
        const deletedNameSet = new Set([...localDeletedNames, ...remoteDeletedNames]);

        // Sync and save any remote tombstones locally
        if (Array.isArray(data.deletedMenuIds) && typeof recordDeletedMenuItemId === 'function') {
            data.deletedMenuIds.forEach(id => recordDeletedMenuItemId(id));
        }
        if (Array.isArray(data.deletedMenuNames) && typeof recordDeletedMenuItemName === 'function') {
            data.deletedMenuNames.forEach(n => recordDeletedMenuItemName(n));
        }

        // If remote has a strictly newer version bumped by another device/admin, remote catalog is authoritative.
        // Clear any stale local tombstones for items that are actively present in remote menu!
        if (incomingMenuVersion > localMenuVersion) {
            data.menu.forEach(m => {
                if (m && !m.isDeleted && m.isAvailable !== false) {
                    const mid = String(m.id || '').trim();
                    const mname = String(m.name || '').trim().toLowerCase();
                    if (mid && deletedIdSet.has(mid)) {
                        deletedIdSet.delete(mid);
                        if (typeof removeDeletedMenuItemId === 'function') removeDeletedMenuItemId(mid);
                    }
                    if (mname && deletedNameSet.has(mname)) {
                        deletedNameSet.delete(mname);
                        if (typeof removeDeletedMenuItemName === 'function') removeDeletedMenuItemName(mname);
                    }
                }
            });
        }

        // Build clean remote menu (excluding all tombstoned items by ID and Name)
        const cleanRemoteMenu = data.menu.filter(m => {
            if (!m) return false;
            const idStr = String(m.id || '');
            const nameStr = String(m.name || '').trim().toLowerCase();
            if (idStr && deletedIdSet.has(idStr)) return false;
            if (nameStr && deletedNameSet.has(nameStr)) return false;
            if (m.isDeleted === true || (m.isAvailable === false && m.is_active === false && m.deletedAt)) return false;
            return true;
        });

        const isLocalCustomized = (typeof isMenuCustomized === 'function') ? isMenuCustomized() : (localStorage.getItem('billnaw_menu_customized') === 'true');
        const isLocalTemplate = (typeof isDefaultTemplateMenu === 'function') && isDefaultTemplateMenu(menuItems);
        const isAuthMode = (typeof isStoreAuthenticated === 'function')
            ? isStoreAuthenticated()
            : Boolean(localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_shop_session') || localStorage.getItem('billnaw_auth_mode') === 'authenticated');

        // Guard against any unversioned 4-item preset template overwriting an authenticated shop's real menu
        const isIncomingTemplate = (typeof isDefaultTemplateMenu === 'function') && isDefaultTemplateMenu(data.menu);
        if (isIncomingTemplate && incomingMenuVersion === 0 && isAuthMode && Array.isArray(menuItems) && menuItems.length > 0 && !isLocalTemplate) {
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        }
        // Uninitialized empty remote document (menu: [], version: 0):
        // Preserve demo seeding only for unauthenticated, non-customized empty stores; never wipe existing local items.
        else if (data.menu.length === 0 && incomingMenuVersion === 0) {
            if (!isAuthMode && !isLocalCustomized && (!Array.isArray(menuItems) || menuItems.length === 0)) {
                const cleanDefaultMenu = [
                    { id: 1, name: "Samosa", category: "Snacks", price: 15, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80&fm=webp" },
                    { id: 2, name: "Tea", category: "Beverages", price: 10, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80&fm=webp" },
                    { id: 3, name: "Chicken Curry", category: "Main Course", price: 140, stock: 4, stockQty: 4, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80&fm=webp" },
                    { id: 4, name: "Masala Coke", category: "Beverages", price: 40, stock: 15, stockQty: 15, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80&fm=webp" }
                ];
                menuItems = cleanDefaultMenu;
                window.menuItems = menuItems;
            }
        }
        // Zero-Lag Optimization: If menu version has not changed and local catalog is populated, avoid full DOM wipe
        // CASE 1: Local is authoritative with higher or equal version
        // (Prevents stale snapshots, background health checks, or legacy docs from overwriting local edits/deletes!)
        else if (localMenuVersion > 0 && incomingMenuVersion <= localMenuVersion && ((Array.isArray(menuItems) && menuItems.length > 0) || incomingMenuVersion < localMenuVersion || cleanRemoteMenu.length === 0)) {
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
            // If cloud document is unversioned (legacy existing shop doc), push local version and catalog back to cloud
            if (incomingMenuVersion === 0 && isLocalCustomized && typeof dispatchBackendStoreSync === 'function') {
                dispatchBackendStoreSync({
                    menu: (menuItems || []).map(item => sanitizeMenuItemForStorage(item)),
                    menuVersion: localMenuVersion,
                    deletedMenuIds: Array.from(deletedIdSet),
                    deletedMenuNames: Array.from(deletedNameSet)
                }, true);
            }
        }
        // CASE 2: Remote has a strictly newer version bumped by another device/admin (including full menu clear [])
        else if (incomingMenuVersion > localMenuVersion) {
            _setLocalStorageIfChanged('billnaw_menu_version', String(incomingMenuVersion));
            if (shopProfile) {
                shopProfile.menuVersion = incomingMenuVersion;
                if (typeof idb !== 'undefined' && idb.set) idb.set('cafe_profile', shopProfile);
            }
            window.currentMenuVersion = incomingMenuVersion;

            // Per-item Last-Edit-Wins (LWW): if local item has a strictly newer updatedAt timestamp than remote item, preserve newer edit
            const _parseMenuTs = (val) => {
                if (typeof val === 'number' && Number.isFinite(val)) return val;
                if (typeof val === 'string' && val.trim() !== '') {
                    const asNum = Number(val);
                    if (Number.isFinite(asNum) && asNum > 0) return asNum;
                    const parsed = Date.parse(val);
                    if (!Number.isNaN(parsed)) return parsed;
                }
                return 0;
            };
            const localItemMap = _buildLocalMenuItemMap(menuItems);
            menuItems = cleanRemoteMenu.map(rm => {
                if (!rm) return rm;
                const lm = (rm.id !== undefined && localItemMap.get('id:' + String(rm.id))) ||
                           (rm.name && localItemMap.get('name:' + String(rm.name).trim().toLowerCase()));
                const lTs = _parseMenuTs(lm?.updatedAt);
                const rTs = _parseMenuTs(rm?.updatedAt);
                const lStockTs = _parseMenuTs(lm?.stockUpdatedAt);
                const rStockTs = _parseMenuTs(rm?.stockUpdatedAt);
                let localWinsMeta = false;
                let merged = { ...rm };
                if (lm && lTs > 0 && lTs > rTs) {
                    merged = { ...rm, ...lm };
                    localWinsMeta = true;
                }
                if (lm && !localWinsMeta && lStockTs > 0 && lStockTs > rStockTs) {
                    merged.trackStock = lm.trackStock;
                    merged.stockQty = lm.stockQty;
                    merged.stock = lm.stock;
                    merged.stockUpdatedAt = lm.stockUpdatedAt;
                    if (lm.wasUnlimitedBeforeOutOfStock !== undefined) merged.wasUnlimitedBeforeOutOfStock = lm.wasUnlimitedBeforeOutOfStock;
                    else delete merged.wasUnlimitedBeforeOutOfStock;
                    if (lm.prevStockQty !== undefined) merged.prevStockQty = lm.prevStockQty;
                    else delete merged.prevStockQty;
                } else if (lm && localWinsMeta && rStockTs > 0 && rStockTs > lStockTs) {
                    merged.trackStock = rm.trackStock;
                    merged.stockQty = rm.stockQty;
                    merged.stock = rm.stock;
                    merged.stockUpdatedAt = rm.stockUpdatedAt;
                    if (rm.wasUnlimitedBeforeOutOfStock !== undefined) merged.wasUnlimitedBeforeOutOfStock = rm.wasUnlimitedBeforeOutOfStock;
                    else delete merged.wasUnlimitedBeforeOutOfStock;
                    if (rm.prevStockQty !== undefined) merged.prevStockQty = rm.prevStockQty;
                    else delete merged.prevStockQty;
                }
                return _preserveLocalCustomDishImages(merged, localItemMap);
            });
            window.menuItems = menuItems;
            _changed.menu = true;
            if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_menu', menuItems);
            }
            if (Array.isArray(data.categories) && data.categories.length > 0) {
                menuCategories = data.categories;
                window.menuCategories = menuCategories;
                _changed.categories = true;
                if (typeof idb !== 'undefined' && idb.set) {
                    idb.set('cafe_categories', menuCategories);
                }
            }
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
            if (window.culinaryInventory && typeof window.culinaryInventory.syncMenuItems === 'function') {
                window.culinaryInventory.syncMenuItems();
            }
        }
        // CASE 3: Local was only the pristine 4-item default template: adopt non-empty clean remote menu
        else if (isLocalTemplate && data.menu.length > 0) {
            const adoptedVer = incomingMenuVersion > 0 ? incomingMenuVersion : 1;
            _setLocalStorageIfChanged('billnaw_menu_version', String(adoptedVer));
            if (shopProfile) shopProfile.menuVersion = adoptedVer;
            window.currentMenuVersion = adoptedVer;

            menuItems = cleanRemoteMenu;
            window.menuItems = menuItems;
            _changed.menu = true;
            if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_menu', menuItems);
            }
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        }
        // CASE 4: Reconcile unversioned legacy catalog (incomingMenuVersion === 0 && localMenuVersion === 0)
        else if (data.menu.length > 0 || incomingMenuVersion > 0) {
            const mergedMap = new Map();
            cleanRemoteMenu.forEach(rm => {
                if (rm && rm.name) {
                    const key = String(rm.name).trim().toLowerCase();
                    mergedMap.set(key, rm);
                }
            });
            if (Array.isArray(menuItems)) {
                menuItems.forEach(lm => {
                    if (lm && lm.name) {
                        const idStr = String(lm.id || '');
                        const key = String(lm.name).trim().toLowerCase();
                        if (deletedIdSet.has(idStr) || deletedNameSet.has(key)) return;

                        if (mergedMap.has(key)) {
                            const existingRemote = mergedMap.get(key);
                            const localTime = Number(lm.updatedAt || 0);
                            const remoteTime = Number(existingRemote.updatedAt || 0);
                            if (localTime >= remoteTime) {
                                mergedMap.set(key, { ...existingRemote, ...lm });
                            }
                        } else {
                            mergedMap.set(key, lm);
                        }
                    }
                });
            }
            menuItems = Array.from(mergedMap.values());
            window.menuItems = menuItems;
            _changed.menu = true;
            if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_menu', menuItems);
            }
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        }
    } else {
        const isAuthMode = (typeof isStoreAuthenticated === 'function')
            ? isStoreAuthenticated()
            : Boolean(localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_shop_session') || localStorage.getItem('billnaw_auth_mode') === 'authenticated');
        if (!isAuthMode && !isMenuCustomized() && (!Array.isArray(menuItems) || menuItems.length === 0)) {
            const cleanDefaultMenu = [
                { id: 1, name: "Samosa", category: "Snacks", price: 15, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1601050690597-df0568f70950?w=600&auto=format&fit=crop&q=80&fm=webp" },
                { id: 2, name: "Tea", category: "Beverages", price: 10, stock: 10, stockQty: 10, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1576092768241-dec231879fc3?w=600&auto=format&fit=crop&q=80&fm=webp" },
                { id: 3, name: "Chicken Curry", category: "Main Course", price: 140, stock: 4, stockQty: 4, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1588166524941-3bf61a9c41db?w=600&auto=format&fit=crop&q=80&fm=webp" },
                { id: 4, name: "Masala Coke", category: "Beverages", price: 40, stock: 15, stockQty: 15, trackStock: true, gstRate: 5, image: "https://images.unsplash.com/photo-1622483767028-3f66f32aef97?w=600&auto=format&fit=crop&q=80&fm=webp" }
            ];
            menuItems = cleanDefaultMenu;
            window.menuItems = menuItems;
            _changed.menu = true;
        }
    }
    const remoteCatsMenuVer = Number(data.menuVersion || 0);
    const localCatsMenuVer = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 0);
    if (Array.isArray(data.categories) && data.categories.length > 0 && !(remoteCatsMenuVer > 0 && localCatsMenuVer > 0 && remoteCatsMenuVer < localCatsMenuVer)) {
        const nextCatJson = JSON.stringify(data.categories);
        if (nextCatJson !== JSON.stringify(menuCategories || [])) {
            menuCategories = data.categories;
            window.menuCategories = menuCategories;
            _changed.categories = true;
            if (typeof idb !== 'undefined' && idb.set) {
                idb.set('cafe_categories', menuCategories);
            }
        }
    } else if (!Array.isArray(menuCategories) || menuCategories.length === 0) {
        menuCategories = ["All", "Snacks", "Beverages", "Main Course"];
        window.menuCategories = menuCategories;
        _changed.categories = true;
    }
    if (Array.isArray(data.customers) && data.customers.length > 0) {
        const custMap = new Map();
        (customersList || []).forEach(c => {
            if (c) {
                const key = String(c.phone || c.id || c.name || Math.random());
                custMap.set(key, c);
            }
        });
        data.customers.forEach(rc => {
            if (rc) {
                const key = String(rc.phone || rc.id || rc.name || Math.random());
                if (custMap.has(key)) {
                    const lc = custMap.get(key);
                    const rTime = Number(rc.updatedAt || rc.lastVisit || 0);
                    const lTime = Number(lc.updatedAt || lc.lastVisit || 0);
                    custMap.set(key, rTime >= lTime ? { ...lc, ...rc } : { ...rc, ...lc });
                } else {
                    custMap.set(key, rc);
                }
            }
        });
        customersList = Array.from(custMap.values());
        window.customersList = customersList;
        _changed.customers = true;
        if (typeof idb !== 'undefined' && idb.set) {
            idb.set('cafe_customers', customersList);
        }
    }
    if (data.tables && typeof data.tables === 'object') {
        if (!tablesInfo || typeof tablesInfo !== 'object') tablesInfo = {};

        const newlyReadyTables = [];
        const newlyAddonTables = [];
        const isAdminOrCashier = isBillingAlertEligibleRole();
        const remoteHistoryList = Array.isArray(data.history)
            ? data.history
            : (data.history && typeof data.history === 'object' ? Object.values(data.history) : []);

        const _parseTableTs = (val) => {
            if (typeof val === 'number' && Number.isFinite(val)) return val;
            if (typeof val === 'string' && val.trim() !== '') {
                const asNum = Number(val);
                if (Number.isFinite(asNum) && asNum > 0) return asNum;
                const parsed = Date.parse(val);
                if (!Number.isNaN(parsed)) return parsed;
            }
            return 0;
        };

        for (const [tId, tData] of Object.entries(data.tables)) {
            if (!_isSafeClientTableId(tId)) continue;
            if (!tData || typeof tData !== 'object' || Array.isArray(tData)) continue;
            const prevTable = Object.prototype.hasOwnProperty.call(tablesInfo, tId) ? tablesInfo[tId] : undefined;
            const prevStatus = prevTable?.status;
            const newStatus = tData.status;
            const prevItems = Array.isArray(prevTable?.items) ? prevTable.items : [];
            const remoteItems = Array.isArray(tData.items) ? tData.items : [];
            const rTime = Math.max(_parseTableTs(tData.updatedAt), _parseTableTs(tData.savedTime), _parseTableTs(tData.clearedAt));
            const lTime = Math.max(_parseTableTs(prevTable?.updatedAt), _parseTableTs(prevTable?.savedTime), _parseTableTs(prevTable?.clearedAt));
            const isRemoteClear = (remoteItems.length === 0 && (newStatus === 'empty' || newStatus === 'vacant' || newStatus === 'cleared' || newStatus === 'available' || newStatus === 'billed' || !newStatus));
            const hasExplicitRemoteClearSignal = Boolean(isRemoteClear && (newStatus === 'billed' || newStatus === 'cleared' || tData.lastOrderId || _parseTableTs(tData.clearedAt) > 0));

            // Session-aware guard against stale remote clear overwriting a locally active table
            if (prevTable && prevItems.length > 0 && isRemoteClear) {
                const localActiveSess = _normalizeClientSessionId(prevTable.tableSessionId) || _normalizeClientSessionId(prevTable.orderId);
                const remoteClearedSess = _normalizeClientSessionId(tData.clearedSessionId);
                if (localActiveSess && remoteClearedSess && localActiveSess !== remoteClearedSess) {
                    continue; // Delayed prior-diner clear must NEVER wipe a different active KOT session
                }
                const isSameSessionClear = Boolean(localActiveSess && remoteClearedSess && localActiveSess === remoteClearedSess);
                if (!isSameSessionClear) {
                    const remoteClearedTs = Math.max(_parseTableTs(tData.clearedAt), _parseTableTs(tData.updatedAt));
                    const localActiveTs = Math.max(_parseTableTs(prevTable.updatedAt), _parseTableTs(prevTable.savedTime));
                    const withinSkewClear = hasExplicitRemoteClearSignal && remoteClearedTs > 0 && (localActiveTs - remoteClearedTs) <= 60000;
                    const hasNewerCheckoutInHistory = remoteHistoryList.some(o => {
                        if (!o) return false;
                        const oTable = String(o.tableId || o.table_id || o.table || '').replace(/^Table\s+/i, '').trim();
                        if (oTable !== String(tId)) return false;
                        const oTs = Number(o.settled_at ? new Date(o.settled_at).getTime() : (o.created_at ? new Date(o.created_at).getTime() : (o.id || 0))) || 0;
                        return oTs >= localActiveTs;
                    });
                    const allowUntimestampedExplicitClear = (remoteClearedTs === 0 && (newStatus === 'billed' || newStatus === 'cleared'));
                    if (!(allowUntimestampedExplicitClear || withinSkewClear || (remoteClearedTs > 0 && remoteClearedTs >= localActiveTs) || hasNewerCheckoutInHistory)) {
                        continue;
                    }
                }
            }

            // Session-aware guard against stale remote active snapshot resurrecting a locally settled/cleared table
            const localClearedTs = _parseTableTs(prevTable?.clearedAt);
            if (prevTable && prevItems.length === 0 && remoteItems.length > 0) {
                const remoteActiveSess = _normalizeClientSessionId(tData.tableSessionId) || _normalizeClientSessionId(tData.orderId);
                const localClearedSess = _normalizeClientSessionId(prevTable.clearedSessionId);
                const localLastOrderId = _normalizeClientSessionId(prevTable.lastOrderId);
                if (
                    remoteActiveSess &&
                    ((localClearedSess && remoteActiveSess === localClearedSess) ||
                      (localLastOrderId && remoteActiveSess === localLastOrderId))
                ) {
                    continue; // Unconditionally block same-session resurrection regardless of device clock skew
                }
                if (localClearedTs > 0) {
                    const rActiveTs = Math.max(_parseTableTs(tData.updatedAt), _parseTableTs(tData.savedTime));
                    const isDistinctNewSession = Boolean(
                        remoteActiveSess &&
                        (localClearedSess || localLastOrderId) &&
                        remoteActiveSess !== localClearedSess &&
                        remoteActiveSess !== localLastOrderId
                    );
                    if (isDistinctNewSession) {
                        if (rActiveTs === 0 || (rActiveTs <= localClearedTs && (localClearedTs - rActiveTs) > 600000)) {
                            continue;
                        }
                    } else if (rActiveTs === 0 || rActiveTs <= localClearedTs) {
                        continue;
                    }
                }
            }

            const useLocalAsBase = Boolean(
                !isRemoteClear &&
                prevTable &&
                prevItems.length > 0 &&
                lTime > 0 &&
                (rTime === 0 || lTime > rTime)
            );

            // Non-mutating clone for merge (respecting LWW base table metadata)
            let mergedTable;
            if (isRemoteClear) {
                const resolvedClearedSess = _normalizeClientSessionId(tData.clearedSessionId) ?? _normalizeClientSessionId(prevTable?.tableSessionId) ?? _normalizeClientSessionId(prevTable?.orderId) ?? _normalizeClientSessionId(prevTable?.clearedSessionId) ?? null;
                mergedTable = {
                    id: String(tId),
                    items: [],
                    status: (newStatus === 'cleared' || newStatus === 'available' || newStatus === 'billed') ? 'empty' : (newStatus || 'empty'),
                    occupied: false,
                    savedTime: null,
                    lastReminder: null,
                    kotPrintedMap: {},
                    addonAddedAt: null,
                    addonAddedBy: '',
                    lastAddonItemName: '',
                    readyForBillingTime: null,
                    readyForBillingBy: null,
                    tableSessionId: null,
                    orderId: null,
                    clearedSessionId: resolvedClearedSess,
                    lastOrderId: tData.lastOrderId ?? prevTable?.lastOrderId ?? null,
                    clearedAt: tData.clearedAt || tData.updatedAt || Date.now(),
                    updatedAt: tData.updatedAt || Date.now()
                };
                if (tData.name || prevTable?.name) mergedTable.name = tData.name || prevTable.name;
            } else {
                mergedTable = prevTable
                    ? (useLocalAsBase ? { ...tData, ...prevTable } : { ...prevTable, ...tData })
                    : { ...tData };
                mergedTable.id = String(tId);
                mergedTable.clearedAt = null;
                mergedTable.clearedSessionId = null;
                if (localClearedTs > 0 && _parseTableTs(mergedTable.updatedAt) <= localClearedTs) {
                    mergedTable.updatedAt = localClearedTs + 1;
                }
            }
            if (prevTable?.clearedAt && (!remoteItems || remoteItems.length === 0) && (!prevItems || prevItems.length === 0)) {
                const pClear = _parseTableTs(prevTable.clearedAt);
                const rClear = _parseTableTs(tData.clearedAt);
                if (pClear >= rClear) {
                    mergedTable.clearedAt = prevTable.clearedAt;
                    if (prevTable.clearedSessionId && !tData.clearedSessionId) {
                        mergedTable.clearedSessionId = prevTable.clearedSessionId;
                    }
                }
            }

            // Preserve qtyKotPrinted, kotPrintedMap, concurrent items within 60s skew & frozen price snapshots for running orders
            if (remoteItems.length > 0 && newStatus !== 'empty' && newStatus !== 'cleared' && newStatus !== 'available' && newStatus !== 'billed') {
                const baseItems = useLocalAsBase ? prevItems : remoteItems;
                const otherItems = useLocalAsBase ? remoteItems : prevItems;
                const allowConcurrentUnion = (lTime === 0 || rTime === 0 || Math.abs(lTime - rTime) <= 60000);
                const mergedItemsState = _mergeTableItemsWithSkuGuard({
                    baseItems,
                    otherItems,
                    prevTable,
                    remoteTable: tData,
                    useLocalAsBase,
                    allowConcurrentUnion
                });
                mergedTable.items = mergedItemsState.items;
                mergedTable.kotPrintedMap = mergedItemsState.kotPrintedMap;
                if (useLocalAsBase && prevTable.status) {
                    mergedTable.status = prevTable.status;
                }
            } else if (!Array.isArray(mergedTable.items)) {
                mergedTable.items = [];
            }

            if (String(mergedTable.status || '').trim().toLowerCase() !== 'ready_for_billing') {
                mergedTable.readyForBillingTime = null;
                mergedTable.readyForBillingBy = null;
            }

            // Detect remote table transitioning to ready_for_billing AFTER LWW resolution
            if (!useLocalAsBase && mergedTable.status === 'ready_for_billing' && prevStatus !== 'ready_for_billing') {
                newlyReadyTables.push({
                    tableId: tId,
                    tableName: mergedTable.name || (typeof getTableName === 'function' ? getTableName(tId) : `Table ${tId}`),
                    staffName: mergedTable.readyForBillingBy || 'Floor Server'
                });
            }

            if (typeof hasUnprintedAddonItems === 'function') {
                const mergedAddon = hasUnprintedAddonItems(mergedTable);
                if (!mergedAddon.hasAddon) {
                    mergedTable.addonAddedAt = null;
                    mergedTable.addonAddedBy = '';
                    mergedTable.lastAddonItemName = '';
                } else {
                    const prevAddonAt = Number(prevTable?.addonAddedAt || 0);
                    const nextAddonAt = Number(mergedTable.addonAddedAt || 0);
                    const hadPriorTableState = Boolean(
                        prevTable && ((Array.isArray(prevTable.items) && prevTable.items.length > 0) || prevTable.updatedAt || prevTable.clearedAt)
                    );
                    const isFreshAddon = !useLocalAsBase && nextAddonAt > prevAddonAt && (hadPriorTableState || (Date.now() - nextAddonAt) < 90000);
                    if (isFreshAddon) {
                        newlyAddonTables.push({
                            tableId: tId,
                            tableName: mergedTable.name || (typeof getTableName === 'function' ? getTableName(tId) : `Table ${tId}`),
                            itemName: mergedTable.lastAddonItemName || '',
                            staffName: mergedTable.addonAddedBy || 'Floor Server',
                            addonAddedAt: nextAddonAt
                        });
                    }
                }
            }

            tablesInfo[tId] = mergedTable;
            _lastPersistedTableState[tId] = {
                hasItems: Array.isArray(mergedTable.items) && mergedTable.items.length > 0,
                status: mergedTable.status || '',
                hash: _computeTableSyncHash(mergedTable)
            };
        }

        const totalTableSlots = (shopProfile && Number(shopProfile.tableCount)) || 10;
        for (let i = 1; i <= totalTableSlots; i++) {
            if (!tablesInfo[i]) {
                tablesInfo[i] = { items: [], status: 'empty', savedTime: null, lastReminder: null };
            }
        }

        window.tablesInfo = tablesInfo;
        _changed.tables = true;
        if (typeof idb !== 'undefined' && idb.set) {
            idb.set('cafe_tables', tablesInfo);
        }

        // Cross-device alert: sound chime and toast notification for Cashier/Admin
        if (isAdminOrCashier && newlyReadyTables.length > 0) {
            newlyReadyTables.forEach(t => {
                if (typeof triggerBillingReadyAlert === 'function') {
                    triggerBillingReadyAlert(t.tableId, t.tableName, t.staffName);
                } else {
                    if (typeof playAlertSound === 'function') playAlertSound();
                    if (typeof showToast === 'function') {
                        showToast(`🔔 ${t.tableName} is Ready for Billing! (${t.staffName})`, 'info');
                    }
                }
            });
        }
        if (isAdminOrCashier && newlyAddonTables.length > 0 && typeof triggerItemAddedAlert === 'function') {
            newlyAddonTables.forEach(t => {
                triggerItemAddedAlert(t.tableId, t.tableName, t.itemName, t.staffName, t.addonAddedAt, { skipSyncUI: true });
            });
        }
    }
    if (Array.isArray(data.history) || (data.history && typeof data.history === 'object')) {
        const remoteList = Array.isArray(data.history) ? data.history : Object.values(data.history);
        // Preserve highest bill number even from >10-day root orders before filtering local cache
        if (typeof recordHighestBillNumber === 'function') recordHighestBillNumber(remoteList);
        const histRetentionCutoffMs = Date.now() - (10 * 24 * 60 * 60 * 1000);
        const orderMap = new Map();
        (orderHistory || []).forEach(o => {
            if (o) {
                if (!o.filterDate || !/^\d{4}-\d{2}-\d{2}$/.test(o.filterDate)) {
                    o.filterDate = (typeof getOrderFilterDate === 'function') ? getOrderFilterDate(o) : (o.date ? o.date.split(',')[0].trim() : getLocalISODate());
                }
                if (!_isRecordWithinRetentionDays(o, histRetentionCutoffMs, 'order')) return;
                const key = String(o.id || o.billNo || o.bill_no || Math.random());
                orderMap.set(key, o);
            }
        });
        remoteList.forEach(o => {
            if (o) {
                if (!o.filterDate || !/^\d{4}-\d{2}-\d{2}$/.test(o.filterDate)) {
                    o.filterDate = (typeof getOrderFilterDate === 'function') ? getOrderFilterDate(o) : (o.date ? o.date.split(',')[0].trim() : getLocalISODate());
                }
                if (!_isRecordWithinRetentionDays(o, histRetentionCutoffMs, 'order')) return;
                const key = String(o.id || o.billNo || o.bill_no || Math.random());
                const existing = orderMap.get(key);
                if (_shouldAcceptIncomingOrder(existing, o)) {
                    const mergedOrder = (isOrderVoided(o) && existing)
                        ? { ...existing, ...o, status: 'VOID', void_audit: o.void_audit || existing.void_audit }
                        : { ...o };
                    orderMap.set(key, _mergePeerOrderWhatsappMeta(mergedOrder, existing));
                } else if (existing) {
                    orderMap.set(key, _mergePeerOrderWhatsappMeta(existing, o));
                }
            }
        });
        orderHistory = Array.from(orderMap.values()).sort((a,b) => (_getOrderSortTimestamp(b) - _getOrderSortTimestamp(a)));
        window.orderHistory = orderHistory;
        _changed.history = true;
        if (typeof recordHighestBillNumber === 'function') recordHighestBillNumber(orderHistory);
        if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
        if (typeof idb !== 'undefined' && idb.set) {
            idb.set('cafe_history', orderHistory);
        }
    }
    if (Array.isArray(data.expenses) || (data.expenses && typeof data.expenses === 'object')) {
        const remoteExp = Array.isArray(data.expenses) ? data.expenses : Object.values(data.expenses);
        const expRetentionCutoffMs = Date.now() - (10 * 24 * 60 * 60 * 1000);
        const expMap = new Map();
        remoteExp.forEach(e => {
            if (e) {
                if (!e.filterDate || !/^\d{4}-\d{2}-\d{2}$/.test(e.filterDate)) {
                    e.filterDate = (typeof getExpenseFilterDate === 'function') ? getExpenseFilterDate(e) : (e.date ? e.date.split(',')[0].trim() : getLocalISODate());
                }
                if (!_isRecordWithinRetentionDays(e, expRetentionCutoffMs, 'expense')) return;
                const key = String(e.id || Math.random());
                expMap.set(key, e);
            }
        });
        (dailyExpenses || []).forEach(e => {
            if (e) {
                if (!e.filterDate || !/^\d{4}-\d{2}-\d{2}$/.test(e.filterDate)) {
                    e.filterDate = (typeof getExpenseFilterDate === 'function') ? getExpenseFilterDate(e) : (e.date ? e.date.split(',')[0].trim() : getLocalISODate());
                }
                if (!_isRecordWithinRetentionDays(e, expRetentionCutoffMs, 'expense')) return;
                const key = String(e.id || Math.random());
                if (!expMap.has(key)) {
                    expMap.set(key, e);
                }
            }
        });
        dailyExpenses = Array.from(expMap.values()).sort((a,b) => (Number(b.id || 0) - Number(a.id || 0)));
        window.dailyExpenses = dailyExpenses;
        _changed.expenses = true;
        if (typeof idb !== 'undefined' && idb.set) {
            idb.set('cafe_expenses', dailyExpenses);
        }
    }

    if (Array.isArray(data.khata)) {
        _changed.khata = true;
        try {
            if (typeof window !== 'undefined' && typeof window.applyRemoteKhataSync === 'function') {
                window.applyRemoteKhataSync(data.khata);
            } else {
                const existingRaw = localStorage.getItem('cafe_khata');
                let localKhata = [];
                try { localKhata = existingRaw ? JSON.parse(existingRaw) : []; } catch (_) {}
                const khataMap = new Map();
                const getRecency = (entry) => {
                    const ts = Number(entry?.updatedAt || entry?.deletedAt || 0);
                    if (Number.isFinite(ts) && ts > 0) return ts;
                    const rawDate = entry?.updatedAt || entry?.deletedAt || entry?.createdDate;
                    const parsed = rawDate ? Date.parse(rawDate) : 0;
                    return Number.isFinite(parsed) ? parsed : 0;
                };
                (Array.isArray(localKhata) ? localKhata : []).forEach((k) => {
                    if (k && k.id) khataMap.set(String(k.id), k);
                });
                data.khata.forEach((k) => {
                    if (!k || !k.id) return;
                    const key = String(k.id);
                    const prev = khataMap.get(key);
                    if (!prev || getRecency(k) >= getRecency(prev)) {
                        khataMap.set(key, k);
                    }
                });
                const mergedKhata = Array.from(khataMap.values()).sort((a, b) => getRecency(b) - getRecency(a));
                if (typeof window !== 'undefined') window.khataList = mergedKhata;
                if (_setLocalStorageIfChanged('cafe_khata', JSON.stringify(mergedKhata))) {
                    if (typeof idb !== 'undefined' && idb.set) {
                        idb.set('cafe_khata', mergedKhata);
                    }
                }
            }
        } catch (khataErr) {
            console.warn('[Khata Sync] Remote khata merge notice:', khataErr);
        }
    }

    if (Array.isArray(data.kots)) {
        _changed.kots = true;
        try {
            const rawPrev = localStorage.getItem('billnaw_active_kots');
            const prevList = rawPrev ? JSON.parse(rawPrev) : [];
            const prevIds = new Set((Array.isArray(prevList) ? prevList : []).map(k => k && (k.kot_id || k.id)).filter(Boolean));
            const mergedKots = _mergeActiveKotsList(prevList, data.kots);
            const nextKotsJson = JSON.stringify(mergedKots);
            if (rawPrev !== nextKotsJson) {
                const hasNewTicket = mergedKots.some(k => k && !prevIds.has(k.kot_id || k.id) && k.status === 'PENDING');

                localStorage.setItem('billnaw_active_kots', nextKotsJson);

                if (hasNewTicket && typeof playKdsAudioChime === 'function') {
                    try { playKdsAudioChime(); } catch(chimeErr) {}
                }
            }
        } catch (kotErr) {
            console.warn('[KDS Sync] KOT update notice:', kotErr);
        }
    }

    if ((_changed.history || _changed.expenses) && typeof pruneClientTransactionalCache === 'function') {
        const snapCutoffMs = Date.now() - (10 * 24 * 60 * 60 * 1000);
        const hasExpiredOrder = Array.isArray(window.orderHistory) && window.orderHistory.some(o => !_isRecordWithinRetentionDays(o, snapCutoffMs, 'order'));
        const hasExpiredExpense = Array.isArray(window.dailyExpenses) && window.dailyExpenses.some(e => !_isRecordWithinRetentionDays(e, snapCutoffMs, 'expense'));
        if (hasExpiredOrder || hasExpiredExpense) {
            pruneClientTransactionalCache(10).catch(() => {});
        }
    }

    // Only coalesce & render the active tab(s) for domains that actually arrived in this snapshot.
    // (Individual sections above already persisted changed keys to idb without duplicating all 8 writes.)
    if (typeof scheduleUIUpdate === 'function') {
        scheduleUIUpdate(_changed);
    } else {
        updateAllUI(_changed);
    }
}
window.handleRemoteFirestoreUpdate = handleRemoteFirestoreUpdate;

// Firestore Store Resolution & Sync Integration (Dual-path: /shops/{storeCode} and /cafes/{cafeId} with /clients/{clientId} fallback)
function _mergeActiveKotsList(localList, remoteList) {
    const map = new Map();
    const parseKotTs = (k) => {
        const raw = k && (k.updated_at || k.updatedAt || k.created_at || k.createdAt || 0);
        if (typeof raw === 'number' && Number.isFinite(raw)) return raw;
        const p = raw ? Date.parse(raw) : 0;
        return Number.isFinite(p) ? p : 0;
    };
    const isTerminalKot = (k) => {
        const s = String(k && k.status || '').toUpperCase();
        return s === 'SERVED' || s === 'CANCELLED';
    };
    const acceptKot = (existing, incoming) => {
        if (!incoming) return existing;
        if (!existing) return incoming;
        if (isTerminalKot(existing) && !isTerminalKot(incoming)) return existing;
        if (isTerminalKot(incoming) && !isTerminalKot(existing)) return incoming;
        return parseKotTs(incoming) > parseKotTs(existing) ? incoming : existing;
    };
    (Array.isArray(localList) ? localList : []).forEach(k => {
        if (!k) return;
        const key = String(k.kot_id || k.id || '');
        if (key) map.set(key, acceptKot(map.get(key), k));
    });
    (Array.isArray(remoteList) ? remoteList : []).forEach(k => {
        if (!k) return;
        const key = String(k.kot_id || k.id || '');
        if (key) map.set(key, acceptKot(map.get(key), k));
    });
    return Array.from(map.values())
        .sort((a, b) => parseKotTs(b) - parseKotTs(a))
        .slice(0, 100);
}
window._mergeActiveKotsList = _mergeActiveKotsList;

function getActiveStoreIdentifier() {
    let sessionStoreCode = null;
    try {
        const sessRaw = localStorage.getItem('billnaw_shop_session');
        if (sessRaw) {
            const sess = JSON.parse(sessRaw);
            if (sess && sess.storeCode && typeof sess.storeCode === 'string' && sess.storeCode.trim().length >= 3) {
                sessionStoreCode = sess.storeCode.trim();
            }
        }
    } catch(e) {}

    const raw = sessionStoreCode ||
                localStorage.getItem('billnaw_store_code') || 
                localStorage.getItem('billnaw_shop_code') ||
                localStorage.getItem('bongbhoj_client_id') ||
                localStorage.getItem('cafeLicenseKey') || 
                (shopProfile && (shopProfile.storeCode || shopProfile.id)) ||
                (typeof myClientID === 'string' && myClientID ? myClientID : null) || 
                null;
    let code = (typeof raw === 'string' && raw.trim().length >= 3) ? raw.trim() : null;

    // Intelligent Legacy & Named Store Fallback:
    // If no explicit storeCode was stored yet, resolve from shopProfile.name or local shop name (e.g. "AMBER & OAK" -> "AMBER___OAK")
    if (!code) {
        const nameRaw = (typeof shopProfile !== 'undefined' && shopProfile?.name && shopProfile.name !== 'billnaw' && shopProfile.name !== 'My Cafe') ? shopProfile.name :
                        (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_shop_name') : null);
        if (nameRaw && typeof nameRaw === 'string' && nameRaw.trim().length >= 2 && nameRaw.trim() !== 'billnaw' && nameRaw.trim() !== 'My Cafe') {
            const derived = nameRaw.trim().replace(/[^A-Za-z0-9_-]/g, '_').toUpperCase();
            if (derived && derived.length >= 3) {
                code = derived;
            }
        }
    }

    if (typeof localStorage !== 'undefined' && !localStorage.getItem('billnaw_store_code') && code) {
        try { localStorage.setItem('billnaw_store_code', code); } catch(e) {}
    }
    return code;
}
window.getActiveStoreIdentifier = getActiveStoreIdentifier;

function getStoreCollectionName(code = null) {
    if (code === '') return 'cafes';
    const targetCode = (code !== null && code !== undefined) ? code : getActiveStoreIdentifier();
    if (!targetCode || typeof targetCode !== 'string') return "shops";
    if (/^\s/.test(targetCode)) return "shops";
    const clean = targetCode.trim().replace(/^\/+|\/+$/g, '').toLowerCase();
    if (clean.startsWith('shop-') || clean.startsWith('shop_')) {
        return "shops";
    }
    if (clean.startsWith('client-') || clean.startsWith('client_') || clean === 'bongbhoj-terminal') {
        return "clients";
    }
    if (clean.startsWith('cafe-') || clean.startsWith('cafe_')) {
        return "cafes";
    }
    return "shops";
}
window.getStoreCollectionName = getStoreCollectionName;

function getStoreDocRef(explicitCode = null, explicitCollection = null) {
    if (!window.firestoreDB || !window.firestoreDoc) return null;
    const code = explicitCode || getActiveStoreIdentifier();
    if (!code) return null;
    const collectionName = explicitCollection || getStoreCollectionName(code);
    return window.firestoreDoc(window.firestoreDB, collectionName, code);
}
window.getStoreDocRef = getStoreDocRef;

function getStoreSubcollectionRef(subcollection, explicitCode = null, explicitCollection = null) {
    if (!window.firestoreDB || !window.firestoreCollection) return null;
    const code = explicitCode || getActiveStoreIdentifier();
    if (!code) return null;
    const collectionName = explicitCollection || getStoreCollectionName(code);
    return window.firestoreCollection(window.firestoreDB, collectionName, code, subcollection);
}
window.getStoreSubcollectionRef = getStoreSubcollectionRef;

function getStoreSubdocRef(subcollection, docId, explicitCode = null, explicitCollection = null) {
    if (!window.firestoreDB || !window.firestoreDoc) return null;
    const code = explicitCode || getActiveStoreIdentifier();
    if (!code) return null;
    const collectionName = explicitCollection || getStoreCollectionName(code);
    return window.firestoreDoc(window.firestoreDB, collectionName, code, subcollection, String(docId));
}
window.getStoreSubdocRef = getStoreSubdocRef;

let firestoreDevicesUnsubscribe = null;
let firestoreSessionsUnsubscribe = null;
let firestoreStaffUnsubscribe = null;

function _isFirebaseAuthReadyForListeners() {
    return !(typeof window !== 'undefined' && window.auth && !window.auth.currentUser);
}

function subscribeDevicesCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreCollection || !window.firestoreOnSnapshot) return null;
    if (!_isFirebaseAuthReadyForListeners()) return null;
    if (firestoreDevicesUnsubscribe) {
        try { firestoreDevicesUnsubscribe(); } catch (e) {}
        firestoreDevicesUnsubscribe = null;
    }
    try {
        const devicesColRef = getStoreSubcollectionRef('devices', targetStoreCode);
        if (!devicesColRef) return null;

        firestoreDevicesUnsubscribe = window.firestoreOnSnapshot(devicesColRef, (snap) => {
            const devices = [];
            snap.forEach(docSnap => {
                devices.push({ id: docSnap.id, ...docSnap.data() });
            });
            window.authorizedDevices = devices;
            try { localStorage.setItem('billnaw_authorized_devices', JSON.stringify(devices)); } catch(e) {}
            if (typeof idb !== 'undefined' && idb.set) { idb.set('billnaw_devices', devices); }

            const myDevId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
            const myRecord = devices.find(d => d.deviceId === myDevId || d.id === myDevId);
            if (myRecord) {
                window.currentDeviceRecord = myRecord;

                if (myRecord.isMaster === true) {
                    if (typeof setMasterTerminal === 'function') setMasterTerminal(true);
                    localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
                    if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
                } else if (myRecord.status === 'AUTHORIZED' && localStorage.getItem('billnaw_device_status') !== 'AUTHORIZED') {
                    localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
                    localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
                    if (myRecord.stationProfile) localStorage.setItem('billnaw_station_profile', myRecord.stationProfile);
                    if (myRecord.deviceName) localStorage.setItem('billnaw_station_name', myRecord.deviceName);

                    if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
                    if (typeof showToast === 'function') showToast(`Terminal approved as ${myRecord.deviceName}!`, 'success');

                    if (typeof applyStationProfileRestrictions === 'function') {
                        applyStationProfileRestrictions();
                    }
                    const targetView = (typeof resolveInitialViewForStation === 'function')
                        ? resolveInitialViewForStation(myRecord.stationProfile)
                        : 'pos';
                    if (typeof switchView === 'function') {
                        switchView(targetView);
                    } else if (typeof switchTabDirect === 'function') {
                        switchTabDirect(targetView);
                    } else if (typeof switchTab === 'function') {
                        switchTab(targetView);
                    }
                    if (typeof attachFirestoreListener === 'function') {
                        attachFirestoreListener();
                    }
                }

                // Status transition: -> REVOKED
                if (myRecord.status === 'REVOKED') {
                    if (typeof handleDeviceRevocation === 'function') {
                        handleDeviceRevocation(myRecord);
                    }
                }

                window.dispatchEvent(new CustomEvent('billnaw:device-status-changed', { detail: { device: myRecord, allDevices: devices } }));
            } else if (typeof isStoreAuthenticated === 'function' && isStoreAuthenticated()) {
                if (localStorage.getItem('billnaw_is_master') === 'true') {
                    return;
                }
                // Device is authenticated to store, but has no record in devices yet.
                // Verify if another device is active for this store:
                const otherActiveMaster = devices.find(d => (d.deviceId !== myDevId && d.id !== myDevId) && (d.isMaster === true || d.status === 'AUTHORIZED'));
                if (!otherActiveMaster && (!devices || devices.length === 0)) {
                    // No other device active: this device is the Master Terminal!
                    if (typeof setMasterTerminal === 'function') setMasterTerminal(true);
                    localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
                    localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
                    if (typeof registerMasterDeviceToCloud === 'function') registerMasterDeviceToCloud(myDevId);
                    if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
                } else if (otherActiveMaster) {
                    // Secondary terminal authenticated under store tenant: auto-authorize & register passively for admin audit
                    localStorage.setItem('billnaw_is_master', 'false');
                    localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
                    localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
                    const devName = localStorage.getItem('billnaw_station_name') || (typeof detectDefaultDeviceName === 'function' ? detectDefaultDeviceName(myDevId) : 'Secondary Terminal');
                    if (typeof registerDeviceToCloud === 'function') registerDeviceToCloud(myDevId, devName, false);
                    if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
                }
            }
            window.dispatchEvent(new CustomEvent('billnaw:devices-updated', { detail: { devices } }));
            // Live Admin Pairing Notification Banner update
            try {
                const banner = document.getElementById('adminPairingNotificationBanner');
                const bannerText = document.getElementById('adminPairingBannerText');
                const isMaster = (typeof isMasterTerminal === 'function') ? isMasterTerminal() : (localStorage.getItem('billnaw_is_master') === 'true');
                const pendingList = Array.isArray(devices) ? devices.filter(d => d.status === 'PENDING') : [];
                if (isMaster && pendingList.length > 0) {
                    if (banner && bannerText) {
                        banner.style.display = 'flex';
                        bannerText.innerText = `${pendingList.length} device${pendingList.length === 1 ? '' : 's'} requesting pairing authorization`;
                    }
                    if (typeof playKdsAudioChime === 'function') {
                        try { playKdsAudioChime(); } catch(chimeErr) {}
                    }
                    if (typeof showToast === 'function') {
                        showToast(`New pairing request from ${pendingList[0].deviceName || pendingList[0].deviceId}`, 'info');
                    }
                    if (typeof window !== 'undefined' && typeof window.dispatchEvent === 'function') {
                        window.dispatchEvent(new CustomEvent('billnaw:device-pairing-requested', {
                            detail: { device: pendingList[0], allPending: pendingList }
                        }));
                    }
                } else if (banner) {
                    banner.style.display = 'none';
                }
            } catch (bannerErr) {}
            if (typeof renderAuthorizedDevicesHub === 'function') renderAuthorizedDevicesHub();
            if (typeof checkDeviceAuthorizationStatus === 'function') checkDeviceAuthorizationStatus();
        }, (err) => {
            console.warn('[Firestore] devices listener warning:', err.message);
            firestoreDevicesUnsubscribe = null;
        });
        return firestoreDevicesUnsubscribe;
    } catch (err) {
        console.warn('Error attaching devices listener:', err);
        return null;
    }
}
window.subscribeDevicesCloudListener = subscribeDevicesCloudListener;

function subscribeSessionsCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreCollection || !window.firestoreOnSnapshot) return null;
    if (!_isFirebaseAuthReadyForListeners()) return null;
    if (firestoreSessionsUnsubscribe) {
        try { firestoreSessionsUnsubscribe(); } catch (e) {}
        firestoreSessionsUnsubscribe = null;
    }
    try {
        const sessionsColRef = getStoreSubcollectionRef('sessions', targetStoreCode);
        if (!sessionsColRef) return null;

        // FinOps Phase 2: Bound /sessions listener to newest 30 sessions ordered by server-stamped lastActiveAt DESC
        // (avoids 24h cutoff blind spots on offline tablets while strictly capping read/realtime cost)
        let queryTarget = sessionsColRef;
        if (typeof window.firestoreQuery === 'function' && typeof window.firestoreLimit === 'function') {
            try {
                queryTarget = (typeof window.firestoreOrderBy === 'function')
                    ? window.firestoreQuery(sessionsColRef, window.firestoreOrderBy('lastActiveAt', 'desc'), window.firestoreLimit(30))
                    : window.firestoreQuery(sessionsColRef, window.firestoreLimit(30));
            } catch (_) {
                queryTarget = sessionsColRef;
            }
        }

        const handleSessionsSnap = (snap) => {
            const sessions = [];
            snap.forEach(docSnap => {
                sessions.push({ id: docSnap.id, ...docSnap.data() });
            });
            window.activeStaffSessions = sessions;
            try { localStorage.setItem('billnaw_active_sessions', JSON.stringify(sessions)); } catch(e) {}
            if (typeof idb !== 'undefined' && idb.set) { idb.set('billnaw_sessions', sessions); }

            const myDevId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
            const activeStaffObj = (typeof window !== 'undefined' && 'currentStaff' in window)
                ? window.currentStaff
                : (typeof currentStaff !== 'undefined' ? currentStaff : null);
            const activeStaffId = activeStaffObj && activeStaffObj.id;
            const activeRoleNorm = activeStaffObj && activeStaffObj.role
                ? (typeof normalizeRole === 'function' ? normalizeRole(activeStaffObj.role) : activeStaffObj.role)
                : '';
            const isMasterOrAdmin = (typeof isMasterTerminal === 'function' && isMasterTerminal()) ||
                (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true') ||
                activeRoleNorm === 'Admin';
            const lastPinVerifiedAt = Number((typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_pin_verified_at')) || 0);

            // Never treat a normal shift logout (status === 'ENDED') as a remote lock,
            // never remotely lock Admin or Master Terminal, and only lock if the session matches our CURRENT session (or a lock timestamp newer than our latest PIN unlock)
            const lockedSession = isMasterOrAdmin ? null : sessions.find(s => {
                if (!s || s.status === 'ENDED') return false;
                const isRemotelyLockedState = (s.status === 'LOCKED' || s.status === 'REVOKED' || s.isLocked === true);
                if (!isRemotelyLockedState) return false;
                if (s.staffRole === 'Admin' || s.isMaster === true) return false;

                const matchesCurrentSess = Boolean(window.currentSessionId && (s.sessionId === window.currentSessionId || s.id === window.currentSessionId));
                const matchesDeviceAndStaff = Boolean(s.deviceId && s.deviceId === myDevId && (!activeStaffId || String(s.staffId) === String(activeStaffId)));
                if (!matchesCurrentSess && !matchesDeviceAndStaff) return false;

                // Ignore stale historical lock docs from BEFORE this staff's most recent PIN unlock
                const lockTs = Date.parse(s.lockedAt || s.revokedAt || s.endedAt || s.lastActiveAt || '') || 0;
                if (lastPinVerifiedAt > 0 && lockTs > 0 && lockTs < lastPinVerifiedAt && !matchesCurrentSess) return false;
                return true;
            });
            if (lockedSession) {
                try { localStorage.setItem('billnaw_session_revoked', 'true'); } catch (e) {}
                window.dispatchEvent(new CustomEvent('billnaw:session-locked', { detail: { session: lockedSession } }));
                let didLock = false;
                if (typeof lockTerminalByRemote === 'function') {
                    didLock = lockTerminalByRemote(lockedSession) !== false;
                } else if (typeof lockPosTerminal === 'function') {
                    lockPosTerminal();
                    didLock = true;
                }
                if (didLock && typeof showToast === 'function') {
                    showToast(lockedSession.status === 'REVOKED' ? "Your staff session was revoked by Admin. Terminal locked." : "Terminal locked remotely.", "error");
                }
            }

            window.dispatchEvent(new CustomEvent('billnaw:sessions-updated', { detail: { sessions } }));
            if (typeof renderLiveSessionCards === 'function') renderLiveSessionCards();
            if (typeof renderStaffManagementUI === 'function') renderStaffManagementUI();
        };

        firestoreSessionsUnsubscribe = window.firestoreOnSnapshot(queryTarget, handleSessionsSnap, (err) => {
            console.warn('[Firestore] sessions listener warning:', err ? err.message : err);
            firestoreSessionsUnsubscribe = null;
        });
        return firestoreSessionsUnsubscribe;
    } catch (err) {
        console.warn('Error attaching sessions listener:', err);
        return null;
    }
}
window.subscribeSessionsCloudListener = subscribeSessionsCloudListener;

function subscribeStaffCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreCollection || !window.firestoreOnSnapshot) return null;
    if (!_isFirebaseAuthReadyForListeners()) return null;
    if (firestoreStaffUnsubscribe) {
        try { firestoreStaffUnsubscribe(); } catch (e) {}
        firestoreStaffUnsubscribe = null;
    }
    try {
        const staffColRef = getStoreSubcollectionRef('staff', targetStoreCode);
        if (!staffColRef) return null;

        firestoreStaffUnsubscribe = window.firestoreOnSnapshot(staffColRef, (snap) => {
            const rawSubDocs = [];
            snap.forEach(docSnap => {
                rawSubDocs.push({ id: docSnap.id, ...docSnap.data() });
            });

            // Strict Tenant Isolation & Deleted Staff Exclusion:
            const deletedSet = new Set((typeof getDeletedStaffIds === 'function' ? getDeletedStaffIds() : []).map(String));
            
            // Known Cross-Tenant Leaked Staff Quarantine (Bapi shop staff ids must never enter Abhijit shop)
            const activeStoreCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (targetStoreCode || window.myClientID || shopProfile?.storeCode || '');
            const shopEmail = String(shopProfile?.ownerEmail || shopProfile?.email || '').toLowerCase().trim();
            const isAbhijitShop = _isLegacyQuarantineTenant(activeStoreCode, shopEmail);
            const BAPI_LEAKED_IDS = new Set(['1793965135000', '1793965355981', '1794229462515', '1794307359978', '1794308489640', '1794308708078', '1794308990021', '1794309081290', '1794310972228']);

            // Authoritative Roster Invariant:
            // The root store document (via remote snapshot or boot hydration) is the primary roster.
            // Unscoped legacy subcollection documents must NEVER inject phantom/orphaned profiles.
            // Freshly-created tenant-scoped non-Admin subdocs explicitly tagged with matching storeCode and active status may hydrate immediately;
            // Admin/Owner additions or elevations MUST come exclusively from the authoritative root store document.
            const normActiveStore = String(activeStoreCode || '').trim().toUpperCase();
            const isPrivilegedRole = (r) => ['admin', 'owner', 'superadmin'].includes(String(r || '').trim().toLowerCase());
            const validSubDocs = rawSubDocs.filter(d => {
                const sId = String(d.id || d.staffId || '').trim();
                if (!sId || deletedSet.has(sId)) return false;
                if (isAbhijitShop && BAPI_LEAKED_IDS.has(sId)) return false;
                const docStore = String(d.storeCode || '').trim().toUpperCase();
                if (docStore && normActiveStore && docStore !== normActiveStore) return false;
                // If authoritative staffList exists, permit matching roster docs OR explicitly tenant-scoped active non-privileged staff docs
                if (Array.isArray(staffList) && staffList.length > 0) {
                    if (staffList.some(s => String(s?.id || s?.staffId) === sId)) return true;
                    const isActiveSubDoc = d.status !== 'REVOKED' && d.status !== 'Inactive' && d.isLocked !== true;
                    if (normActiveStore && docStore === normActiveStore && d.name && isActiveSubDoc && !isPrivilegedRole(d.role)) {
                        return true;
                    }
                    return false;
                }
                return Boolean(normActiveStore && docStore === normActiveStore && d.status !== 'REVOKED' && d.status !== 'Inactive' && d.isLocked !== true);
            });

            const activeStaff = (typeof window !== 'undefined' && window.currentStaff) || (typeof currentStaff !== 'undefined' ? currentStaff : null);
            if (activeStaff && activeStaff.role !== 'Admin') {
                const activeIdStr = String(activeStaff.id);
                const isExplicitlyRevoked = deletedSet.has(activeIdStr) ||
                    (isAbhijitShop && BAPI_LEAKED_IDS.has(activeIdStr)) ||
                    (Array.isArray(staffList) && staffList.length > 0 && !staffList.some(s => String(s?.id || s?.staffId) === activeIdStr));

                const matchingSubDoc = validSubDocs.find(s => String(s.id || s.staffId) === activeIdStr);
                const isExplicitlyRevokedInSubDoc = Boolean(matchingSubDoc && (matchingSubDoc.status === 'REVOKED' || matchingSubDoc.status === 'Inactive' || matchingSubDoc.isLocked === true));

                if (isExplicitlyRevoked || isExplicitlyRevokedInSubDoc) {
                    try { localStorage.setItem('billnaw_session_revoked', 'true'); } catch (e) {}
                    if (typeof lockTerminalByRemote === 'function') {
                        lockTerminalByRemote({ staffId: activeStaff.id, status: 'REVOKED', reason: 'Staff profile removed by Admin' });
                    } else if (typeof logoutStaff === 'function') {
                        logoutStaff();
                    }
                    if (typeof showToast === 'function') {
                        showToast("Your staff profile has been removed by Admin. Session logged out.", "error");
                    }
                }
            }

            // Merge allowlisted fields (role, name, PIN hash/salt, status) & tenant-scoped new non-Admin staff from subcollection
            if (Array.isArray(staffList) && staffList.length > 0) {
                const subMap = new Map(validSubDocs.map(d => [String(d.id || d.staffId), d]));
                const existingIds = new Set();
                let updated = false;
                const normalizeStaffMember = (rawMember) => {
                    if (typeof buildStaffAccessProfile === 'function') {
                        const access = buildStaffAccessProfile(rawMember);
                        return { ...rawMember, role: access.role, permissions: access.permissions, allowedTabs: access.allowedTabs };
                    }
                    return rawMember;
                };
                const reconciled = staffList.map(member => {
                    const mId = String(member.id || member.staffId || '');
                    if (mId) existingIds.add(mId);
                    const subDoc = subMap.get(mId);
                    if (subDoc) {
                        const newHash = subDoc.pin_hash || subDoc.pinHash;
                        const oldHash = member.pin_hash || member.pinHash;
                        const newSalt = subDoc.pin_salt || subDoc.pinSalt;
                        const oldSalt = member.pin_salt || member.pinSalt;
                        const newStatus = subDoc.status;
                        const oldStatus = member.status;
                        // Prevent subcollection self-escalation of non-Admin staff to Admin/Owner/SuperAdmin
                        const proposedRole = subDoc.role;
                        const safeRole = (proposedRole && (!isPrivilegedRole(proposedRole) || isPrivilegedRole(member.role)))
                            ? proposedRole
                            : member.role;
                        const oldRole = member.role;
                        const newName = subDoc.name;
                        const oldName = member.name;
                        const newLocked = Boolean(subDoc.isLocked);
                        const oldLocked = Boolean(member.isLocked);
                        if (
                            (newHash && newHash !== oldHash) ||
                            (newSalt && newSalt !== oldSalt) ||
                            (newStatus && newStatus !== oldStatus) ||
                            (safeRole && safeRole !== oldRole) ||
                            (newName && newName !== oldName) ||
                            (newLocked !== oldLocked)
                        ) {
                            updated = true;
                            const mergedMember = {
                                ...member,
                                name: newName || member.name,
                                role: safeRole || member.role,
                                status: newStatus || member.status,
                                isLocked: newLocked
                            };
                            if (newHash) {
                                mergedMember.pinHash = newHash;
                                mergedMember.pin_hash = newHash;
                            } else if (oldHash && subDoc.hasPin !== false) {
                                mergedMember.pinHash = oldHash;
                                mergedMember.pin_hash = oldHash;
                            }
                            if (newSalt) {
                                mergedMember.pinSalt = newSalt;
                                mergedMember.pin_salt = newSalt;
                            } else if (oldSalt && subDoc.hasPin !== false) {
                                mergedMember.pinSalt = oldSalt;
                                mergedMember.pin_salt = oldSalt;
                            }
                            if (subDoc.updatedAt) mergedMember.updatedAt = subDoc.updatedAt;
                            return normalizeStaffMember(mergedMember);
                        }
                    }
                    return member;
                });

                // Append newly-created tenant-scoped active non-privileged staff subdocs not yet present in local staffList
                validSubDocs.forEach(subDoc => {
                    const sId = String(subDoc.id || subDoc.staffId || '').trim();
                    const docStore = String(subDoc.storeCode || '').trim().toUpperCase();
                    const isActiveSubDoc = subDoc.status !== 'REVOKED' && subDoc.status !== 'Inactive' && subDoc.isLocked !== true;
                    if (sId && !existingIds.has(sId) && normActiveStore && docStore === normActiveStore && subDoc.name && isActiveSubDoc && !isPrivilegedRole(subDoc.role)) {
                        updated = true;
                        reconciled.push(normalizeStaffMember(subDoc));
                    }
                });

                if (updated) {
                    staffList = reconciled;
                    window.staffList = staffList;
                    if (typeof idb !== 'undefined' && idb.set) { idb.set('cafe_staff', staffList); }
                    try { localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList)); } catch(e) {}
                    // Live RBAC refresh if active staff member's own role/permissions/tabs changed in subcollection
                    if (activeStaff && activeStaff.id !== undefined) {
                        const latestSelf = staffList.find(s => String(s.id || s.staffId) === String(activeStaff.id));
                        if (latestSelf && typeof cacheStaffAccessProfile === 'function') {
                            const prevRoleStr = String(activeStaff.role || '');
                            const prevPermsJson = JSON.stringify(activeStaff.permissions || null);
                            const prevTabsJson = JSON.stringify(activeStaff.allowedTabs || null);
                            const nextAccess = cacheStaffAccessProfile(latestSelf);
                            const nextPermsJson = JSON.stringify(nextAccess?.permissions || latestSelf.permissions || null);
                            const nextTabsJson = JSON.stringify(nextAccess?.allowedTabs || latestSelf.allowedTabs || null);
                            if (prevRoleStr !== String(nextAccess?.role || '') || prevPermsJson !== nextPermsJson || prevTabsJson !== nextTabsJson) {
                                if (typeof applyStationProfileRestrictions === 'function') applyStationProfileRestrictions();
                                if (typeof enforcePermissions === 'function') enforcePermissions();
                            }
                        }
                    }
                    if (typeof renderStaffManagementUI === 'function') renderStaffManagementUI();
                    if (typeof renderLoginStaffPicker === 'function') renderLoginStaffPicker();
                    if (typeof renderStaffList === 'function') renderStaffList();
                    if (typeof renderAvatarPicker === 'function') renderAvatarPicker();
                }
            }
            window.dispatchEvent(new CustomEvent('billnaw:staff-updated', { detail: { staff: validSubDocs } }));
        }, (err) => {
            console.warn('[Firestore] staff listener warning:', err.message);
            firestoreStaffUnsubscribe = null;
        });
        return firestoreStaffUnsubscribe;
    } catch (err) {
        console.warn('Error attaching staff listener:', err);
        return null;
    }
}
window.subscribeStaffCloudListener = subscribeStaffCloudListener;

let firestoreInvoicesUnsubscribe = null;

function subscribeInvoicesCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreCollection || !window.firestoreOnSnapshot) return null;
    if (firestoreInvoicesUnsubscribe) {
        try { firestoreInvoicesUnsubscribe(); } catch (e) {}
        firestoreInvoicesUnsubscribe = null;
    }
    try {
        const invoicesColRef = getStoreSubcollectionRef('invoices', targetStoreCode);
        if (!invoicesColRef) return null;

        const tenDaysAgoISO = new Date(Date.now() - (10 * 24 * 60 * 60 * 1000)).toISOString();
        let queryTarget = invoicesColRef;
        if (window.firestoreQuery && window.firestoreWhere) {
            try {
                const constraints = [window.firestoreWhere('created_at', '>=', tenDaysAgoISO)];
                if (typeof window.firestoreOrderBy === 'function') {
                    constraints.push(window.firestoreOrderBy('created_at', 'desc'));
                }
                if (typeof window.firestoreLimit === 'function') {
                    constraints.push(window.firestoreLimit(50));
                }
                queryTarget = window.firestoreQuery(invoicesColRef, ...constraints);
            } catch (qErr) {
                queryTarget = invoicesColRef;
            }
        }

        const handleInvoiceSnap = (snap) => {
            const invoices = [];
            snap.forEach(docSnap => {
                const data = docSnap.data();
                if (!data.created_at || data.created_at >= tenDaysAgoISO) {
                    invoices.push({ id: docSnap.id, ...data });
                }
            });
            if (invoices.length > 0) {
                if (typeof recordHighestBillNumber === 'function') {
                    try { recordHighestBillNumber(invoices); } catch (_) {}
                }
                const orderMap = new Map((orderHistory || []).map(o => [String(o.id || o.billNo || o.bill_no || ''), o]));
                let hasNewInvoices = false;
                invoices.forEach(inv => {
                    const key = String(inv.id || inv.bill_no || inv.billNo || '');
                    if (!key) return;
                    if (!orderMap.has(key)) {
                        hasNewInvoices = true;
                        const totalAmount = inv.amount !== undefined ? Number(inv.amount) : (inv.final_payable_paise !== undefined ? inv.final_payable_paise / 100 : 0);
                        const rawItems = Array.isArray(inv.rawItems) ? inv.rawItems : (Array.isArray(inv.items) ? inv.items : []);
                        const itemsDisplay = typeof inv.items === 'string' && inv.items.trim()
                            ? inv.items
                            : rawItems.map(it => `${it.qty || it.quantity || 1}x ${it.name || 'Item'}`).join(', ');
                        const formattedOrder = {
                            ...inv,
                            id: inv.id || Date.now(),
                            billNo: inv.billNo || inv.bill_no || inv.id,
                            date: inv.date || (inv.created_at ? new Date(inv.created_at).toLocaleString() : new Date().toLocaleString()),
                            filterDate: (typeof getOrderFilterDate === 'function') ? getOrderFilterDate(inv) : getLocalISODate(),
                            table: inv.table || inv.table_id || 'Takeaway',
                            orderType: inv.orderType || inv.order_type || 'Dine-In',
                            paymentMode: inv.paymentMode || inv.payment_mode || inv.payment_method || 'Cash',
                            customer: inv.customer || inv.customer_name || '',
                            biller: inv.biller || inv.biller_name || 'Staff',
                            items: itemsDisplay,
                            rawItems: rawItems,
                            amount: totalAmount,
                            grossSubtotal: inv.grossSubtotal !== undefined ? Number(inv.grossSubtotal) : totalAmount,
                            subtotal: inv.subtotal !== undefined ? Number(inv.subtotal) : totalAmount,
                            tax: inv.tax || 0,
                            discountAmount: inv.discountAmount || 0,
                            status: inv.status,
                            void_audit: inv.void_audit,
                            void_reason: inv.void_reason,
                            voided_by: inv.voided_by,
                            voided_at: inv.voided_at,
                            created_at: inv.created_at,
                            settled_at: inv.settled_at,
                            updatedAt: inv.updatedAt,
                            edit_audit: inv.edit_audit
                        };
                        orderMap.set(key, formattedOrder);
                    } else {
                        const existing = orderMap.get(key);
                        if (isOrderVoided(inv) && !isOrderVoided(existing)) {
                            hasNewInvoices = true;
                            orderMap.set(key, {
                                ...existing,
                                status: 'VOID',
                                void_audit: inv.void_audit || existing.void_audit || (inv.void_reason ? { void_reason: inv.void_reason, voided_by_staff_id: inv.voided_by || '', voided_at: inv.voided_at || '' } : null),
                                void_reason: inv.void_reason || inv.void_audit?.void_reason || existing.void_reason,
                                voided_by: inv.voided_by || inv.void_audit?.voided_by_staff_id || existing.voided_by,
                                voided_at: inv.voided_at || inv.void_audit?.voided_at || existing.voided_at
                            });
                        } else if (!isOrderVoided(existing) && !isOrderVoided(inv)) {
                            const invTs = _parseOrderComparableTs(inv);
                            const exTs = _parseOrderComparableTs(existing);
                            const invEditVer = Number(inv.editVersion || 0);
                            const exEditVer = Number(existing.editVersion || 0);
                            if (invEditVer > exEditVer || (invEditVer === exEditVer && invTs > exTs)) {
                                hasNewInvoices = true;
                                const totalAmount = inv.amount !== undefined ? Number(inv.amount) : (inv.final_payable_paise !== undefined ? inv.final_payable_paise / 100 : existing.amount);
                                const rawItems = inv.rawItems || inv.items || existing.rawItems || [];
                                const mergedNewer = {
                                    ...existing,
                                    ...inv,
                                    rawItems,
                                    items: Array.isArray(rawItems) ? rawItems.map(it => `${it.qty || it.quantity || 1}x ${it.name || 'Item'}`).join(', ') : existing.items,
                                    amount: totalAmount
                                };
                                orderMap.set(key, _mergePeerOrderWhatsappMeta(mergedNewer, existing));
                            } else {
                                const withWaMeta = _mergePeerOrderWhatsappMeta(existing, inv);
                                if (withWaMeta !== existing) {
                                    hasNewInvoices = true;
                                    orderMap.set(key, withWaMeta);
                                }
                            }
                        }
                    }
                });
                if (hasNewInvoices) {
                    orderHistory = Array.from(orderMap.values()).sort((a,b) => (_getOrderSortTimestamp(b) - _getOrderSortTimestamp(a)));
                    window.orderHistory = orderHistory;
                    if (typeof syncDailyReportSummaryCache === 'function') syncDailyReportSummaryCache();
                    if (typeof idb !== 'undefined' && idb.set) {
                        idb.set('cafe_history', orderHistory);
                    }
                    if (typeof renderDashboardAnalytics === 'function') {
                        const dashTab = document.getElementById('dashboard');
                        if (dashTab && dashTab.classList.contains('active')) {
                            renderDashboardAnalytics();
                        }
                    }
                }
            }
            window.dispatchEvent(new CustomEvent('billnaw:invoices-updated', { detail: { invoices } }));
        };

        firestoreInvoicesUnsubscribe = window.firestoreOnSnapshot(queryTarget, handleInvoiceSnap, (err) => {
            console.warn('[Firestore] invoices listener warning:', err ? err.message : err);
            // Resilient bounded fallback: order newest-first so >50-invoice cafes always stream latest bills
            if (queryTarget !== invoicesColRef) {
                try {
                    let boundedFallback = invoicesColRef;
                    if (typeof window.firestoreQuery === 'function' && typeof window.firestoreLimit === 'function') {
                        boundedFallback = (typeof window.firestoreOrderBy === 'function')
                            ? window.firestoreQuery(invoicesColRef, window.firestoreOrderBy('created_at', 'desc'), window.firestoreLimit(50))
                            : window.firestoreQuery(invoicesColRef, window.firestoreLimit(50));
                    }
                    firestoreInvoicesUnsubscribe = window.firestoreOnSnapshot(boundedFallback, handleInvoiceSnap, (fallbackErr) => {
                        console.warn('[Firestore] invoices fallback warning:', fallbackErr ? fallbackErr.message : fallbackErr);
                        firestoreInvoicesUnsubscribe = null;
                    });
                } catch (fallbackEx) {
                    firestoreInvoicesUnsubscribe = null;
                }
            } else {
                firestoreInvoicesUnsubscribe = null;
            }
        });
        return firestoreInvoicesUnsubscribe;
    } catch (err) {
        console.warn('Error attaching invoices listener:', err);
        return null;
    }
}
window.subscribeInvoicesCloudListener = subscribeInvoicesCloudListener;

let firestoreTablesUnsubscribe = null;

// Per-tab writer identity used to suppress redundant server self-echoes on root/subcollection snapshots
const _syncClientInstanceId = 'tab_' + Math.random().toString(36).slice(2, 10) + '_' + Date.now().toString(36);
let _lastSelfWriteUpdatedAt = '';

function _syncTablesSubcollectionDocs(tablesDelta, targetStoreCode = null) {
    if (!tablesDelta || typeof tablesDelta !== 'object') return;
    if (!window.firestoreDB || !window.firestoreDoc || !window.firestoreSetDoc) return;
    const storeCode = targetStoreCode || getActiveStoreIdentifier();
    if (typeof storeCode !== 'string' || !/^[A-Za-z0-9_-]{2,64}$/.test(storeCode) || /^__.*__$/.test(storeCode)) return;
    const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
    const tsIso = new Date().toISOString();
    for (const [tId, tData] of Object.entries(tablesDelta)) {
        if (!_isSafeClientTableId(tId)) continue;
        if (!tData || typeof tData !== 'object' || Array.isArray(tData)) continue;
        try {
            const tableDocRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode, 'tables', String(tId));
            if (tableDocRef) {
                window.firestoreSetDoc(tableDocRef, {
                    ...tData,
                    id: String(tId),
                    _writerId: _syncClientInstanceId,
                    _syncedAt: tsIso
                }, { merge: true }).catch(() => {});
            }
        } catch (_) {}
    }
}

function subscribeTablesCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreCollection || !window.firestoreOnSnapshot) return null;
    if (firestoreTablesUnsubscribe) {
        try { firestoreTablesUnsubscribe(); } catch(e) {}
        firestoreTablesUnsubscribe = null;
    }
    try {
        const storeCode = targetStoreCode || getActiveStoreIdentifier();
        if (typeof storeCode !== 'string' || !/^[A-Za-z0-9_-]{2,64}$/.test(storeCode) || /^__.*__$/.test(storeCode)) return null;

        const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
        const tablesColRef = window.firestoreCollection(window.firestoreDB, rootCol, storeCode, 'tables');
        if (!tablesColRef) return null;

        const parseTs = (val) => {
            if (typeof val === 'number' && Number.isFinite(val)) return val;
            if (typeof val === 'string' && val.trim() !== '') {
                const asNum = Number(val);
                if (Number.isFinite(asNum) && asNum > 0) return asNum;
                const parsed = Date.parse(val);
                if (!Number.isNaN(parsed)) return parsed;
            }
            return 0;
        };

        firestoreTablesUnsubscribe = window.firestoreOnSnapshot(tablesColRef, (snap) => {
            if (!snap) return;
            // Filter per-document (never collection-wide hasPendingWrites) so pending writes on Table 1
            // never cause remote docChanges() for Table 4 to be permanently dropped.
            const changes = typeof snap.docChanges === 'function' ? snap.docChanges() : null;
            const entries = [];
            if (Array.isArray(changes)) {
                changes.forEach((ch) => {
                    if (ch && ch.type === 'removed' && ch.doc) {
                        if (ch.doc.metadata && ch.doc.metadata.hasPendingWrites) return;
                        entries.push({
                            id: ch.doc.id,
                            data: {
                                id: ch.doc.id,
                                status: 'cleared',
                                items: [],
                                clearedAt: Date.now(),
                                updatedAt: Date.now()
                            }
                        });
                        return;
                    }
                    if (ch && ch.type !== 'removed' && ch.doc && typeof ch.doc.data === 'function') {
                        if (ch.doc.metadata && ch.doc.metadata.hasPendingWrites) return;
                        entries.push({ id: ch.doc.id, data: ch.doc.data() });
                    }
                });
            } else if (typeof snap.forEach === 'function') {
                snap.forEach((d) => {
                    if (d && typeof d.data === 'function') {
                        if (d.metadata && d.metadata.hasPendingWrites) return;
                        entries.push({ id: d.id, data: d.data() });
                    }
                });
            }
            if (entries.length === 0) return;

            if (!tablesInfo || typeof tablesInfo !== 'object') tablesInfo = {};
            let anyApplied = false;
            const newlyReadyTables = [];
            const newlyAddonTables = [];
            const isAdminOrCashier = typeof isBillingAlertEligibleRole === 'function' ? isBillingAlertEligibleRole() : false;

            for (const { id: docId, data: tData } of entries) {
                if (!tData || typeof tData !== 'object' || Array.isArray(tData)) continue;
                if (tData._writerId === _syncClientInstanceId) continue;

                const tId = String(docId || '').trim();
                if (!_isSafeClientTableId(tId)) continue;

                const prevTable = Object.prototype.hasOwnProperty.call(tablesInfo, tId) ? tablesInfo[tId] : undefined;
                const prevItems = Array.isArray(prevTable?.items) ? prevTable.items : [];
                const remoteItems = Array.isArray(tData.items) ? tData.items : [];
                const newStatus = tData.status || '';
                const rTime = Math.max(parseTs(tData.updatedAt), parseTs(tData.savedTime), parseTs(tData.clearedAt));
                const lTime = Math.max(parseTs(prevTable?.updatedAt), parseTs(prevTable?.savedTime), parseTs(prevTable?.clearedAt));
                const isRemoteClear = remoteItems.length === 0 && (newStatus === 'empty' || newStatus === 'vacant' || newStatus === 'cleared' || newStatus === 'available' || newStatus === 'billed' || !newStatus);
                const hasExplicitRemoteClear = Boolean(isRemoteClear && (newStatus === 'billed' || newStatus === 'cleared' || tData.lastOrderId || parseTs(tData.clearedAt) > 0));

                // Session-aware guard against stale/different-session empty subdoc overwriting a locally active table
                if (prevTable && prevItems.length > 0 && isRemoteClear) {
                    const localActiveSess = _normalizeClientSessionId(prevTable.tableSessionId) || _normalizeClientSessionId(prevTable.orderId);
                    const remoteClearedSess = _normalizeClientSessionId(tData.clearedSessionId);
                    if (localActiveSess && remoteClearedSess && localActiveSess !== remoteClearedSess) {
                        continue;
                    }
                    const isSameSessionClear = Boolean(localActiveSess && remoteClearedSess && localActiveSess === remoteClearedSess);
                    if (!isSameSessionClear) {
                        const remoteClearedTs = Math.max(parseTs(tData.clearedAt), parseTs(tData.updatedAt));
                        const localActiveTs = Math.max(parseTs(prevTable.updatedAt), parseTs(prevTable.savedTime));
                        const withinSkewClear = hasExplicitRemoteClear && remoteClearedTs > 0 && (localActiveTs - remoteClearedTs) <= 60000;
                        const allowUntimestampedExplicitClear = (remoteClearedTs === 0 && (newStatus === 'billed' || newStatus === 'cleared'));
                        if (!(allowUntimestampedExplicitClear || withinSkewClear || (remoteClearedTs > 0 && remoteClearedTs >= localActiveTs))) {
                            continue;
                        }
                    }
                }

                // Skip stale table subdoc updates only when outside 60s clock skew window and not a checkout clear
                if (prevTable && lTime > 0 && rTime > 0 && (lTime - rTime) > 60000 && !isRemoteClear) {
                    const remoteActiveSess = _normalizeClientSessionId(tData.tableSessionId) || _normalizeClientSessionId(tData.orderId);
                    const localClearedSess = _normalizeClientSessionId(prevTable.clearedSessionId);
                    const localLastOrderId = _normalizeClientSessionId(prevTable.lastOrderId);
                    const isDistinctNewKotWithinSkew = Boolean(
                        prevItems.length === 0 &&
                        remoteItems.length > 0 &&
                        remoteActiveSess &&
                        (localClearedSess || localLastOrderId) &&
                        remoteActiveSess !== localClearedSess &&
                        remoteActiveSess !== localLastOrderId &&
                        (lTime - rTime) <= 600000
                    );
                    if (!isDistinctNewKotWithinSkew) continue;
                }

                // Session-aware protection for locally cleared table against stale active snapshot
                const localClearedTs = parseTs(prevTable?.clearedAt);
                if (prevTable && prevItems.length === 0 && remoteItems.length > 0) {
                    const remoteActiveSess = _normalizeClientSessionId(tData.tableSessionId) || _normalizeClientSessionId(tData.orderId);
                    const localClearedSess = _normalizeClientSessionId(prevTable.clearedSessionId);
                    const localLastOrderId = _normalizeClientSessionId(prevTable.lastOrderId);
                    if (
                        remoteActiveSess &&
                        ((localClearedSess && remoteActiveSess === localClearedSess) ||
                          (localLastOrderId && remoteActiveSess === localLastOrderId))
                    ) {
                        continue;
                    }
                    if (localClearedTs > 0) {
                        const isDistinctNewSession = Boolean(
                            remoteActiveSess &&
                            (localClearedSess || localLastOrderId) &&
                            remoteActiveSess !== localClearedSess &&
                            remoteActiveSess !== localLastOrderId
                        );
                        if (isDistinctNewSession) {
                            if (rTime === 0 || (rTime <= localClearedTs && (localClearedTs - rTime) > 600000)) {
                                continue;
                            }
                        } else if (rTime === 0 || rTime <= localClearedTs) {
                            continue;
                        }
                    }
                }

                const cleanRemote = { ...tData, id: tId };
                delete cleanRemote._writerId;
                delete cleanRemote._syncedAt;

                const useLocalAsBase = Boolean(
                    !isRemoteClear &&
                    prevTable &&
                    prevItems.length > 0 &&
                    lTime > 0 &&
                    (rTime === 0 || lTime > rTime)
                );

                let mergedTable;
                if (isRemoteClear) {
                    // Clean reset on empty/cleared/available/billed transition without downgrading newer clearedAt/clearedSessionId
                    const pClearTs = parseTs(prevTable?.clearedAt);
                    const rClearTs = parseTs(cleanRemote.clearedAt) || parseTs(cleanRemote.updatedAt);
                    const keepPrevClearMeta = Boolean(prevTable && prevItems.length === 0 && pClearTs > 0 && pClearTs >= rClearTs);
                    mergedTable = {
                        id: tId,
                        items: [],
                        status: (newStatus === 'cleared' || newStatus === 'available' || newStatus === 'billed') ? 'empty' : (newStatus || 'empty'),
                        occupied: false,
                        savedTime: null,
                        lastReminder: null,
                        kotPrintedMap: {},
                        addonAddedAt: null,
                        addonAddedBy: '',
                        lastAddonItemName: '',
                        readyForBillingTime: null,
                        readyForBillingBy: null,
                        tableSessionId: null,
                        orderId: null,
                        clearedSessionId: keepPrevClearMeta
                            ? (prevTable.clearedSessionId ?? cleanRemote.clearedSessionId ?? null)
                            : (cleanRemote.clearedSessionId ?? prevTable?.tableSessionId ?? prevTable?.orderId ?? prevTable?.clearedSessionId ?? null),
                        lastOrderId: keepPrevClearMeta
                            ? (prevTable.lastOrderId ?? cleanRemote.lastOrderId ?? null)
                            : (cleanRemote.lastOrderId ?? prevTable?.lastOrderId ?? null),
                        clearedAt: keepPrevClearMeta ? prevTable.clearedAt : (cleanRemote.clearedAt || cleanRemote.updatedAt || Date.now()),
                        updatedAt: keepPrevClearMeta ? Math.max(parseTs(prevTable.updatedAt), parseTs(cleanRemote.updatedAt)) || prevTable.clearedAt : (cleanRemote.updatedAt || Date.now())
                    };
                    if (cleanRemote.name || prevTable?.name) mergedTable.name = cleanRemote.name || prevTable.name;
                } else {
                    mergedTable = prevTable
                        ? (useLocalAsBase ? { ...cleanRemote, ...prevTable } : { ...prevTable, ...cleanRemote })
                        : { ...cleanRemote };
                    mergedTable.id = tId;
                    mergedTable.clearedAt = null;
                    mergedTable.clearedSessionId = null;
                    if (localClearedTs > 0 && parseTs(mergedTable.updatedAt) <= localClearedTs) {
                        mergedTable.updatedAt = localClearedTs + 1;
                    }
                    const baseItems = useLocalAsBase ? prevItems : remoteItems;
                    const otherItems = useLocalAsBase ? remoteItems : prevItems;
                    const allowConcurrentUnion = (lTime === 0 || rTime === 0 || Math.abs(lTime - rTime) <= 60000);
                    const mergedItemsState = _mergeTableItemsWithSkuGuard({
                        baseItems,
                        otherItems,
                        prevTable,
                        remoteTable: cleanRemote,
                        useLocalAsBase,
                        allowConcurrentUnion
                    });
                    mergedTable.items = mergedItemsState.items;
                    mergedTable.kotPrintedMap = mergedItemsState.kotPrintedMap;
                    if (String(mergedTable.status || '').trim().toLowerCase() !== 'ready_for_billing') {
                        mergedTable.readyForBillingTime = null;
                        mergedTable.readyForBillingBy = null;
                    }
                }

                let mergedHasAddon = false;
                if (typeof hasUnprintedAddonItems === 'function') {
                    const mergedAddon = hasUnprintedAddonItems(mergedTable);
                    mergedHasAddon = mergedAddon.hasAddon;
                    if (!mergedHasAddon) {
                        mergedTable.addonAddedAt = null;
                        mergedTable.addonAddedBy = '';
                        mergedTable.lastAddonItemName = '';
                    }
                }

                const nextHash = _computeTableSyncHash(mergedTable);
                if (_lastPersistedTableState[tId]?.hash === nextHash) continue;

                if (mergedTable.status === 'ready_for_billing' && prevTable?.status !== 'ready_for_billing') {
                    newlyReadyTables.push({
                        tableId: tId,
                        tableName: mergedTable.name || (typeof getTableName === 'function' ? getTableName(tId) : `Table ${tId}`),
                        staffName: mergedTable.readyForBillingBy || 'Floor Server'
                    });
                }
                if (mergedHasAddon) {
                    const prevAddonAt = Number(prevTable?.addonAddedAt || 0);
                    const nextAddonAt = Number(mergedTable.addonAddedAt || 0);
                    const hadPriorTableState = Boolean(
                        prevTable && ((Array.isArray(prevTable.items) && prevTable.items.length > 0) || prevTable.updatedAt || prevTable.clearedAt)
                    );
                    const isFreshAddon = nextAddonAt > prevAddonAt && (hadPriorTableState || (Date.now() - nextAddonAt) < 90000);
                    if (isFreshAddon) {
                        newlyAddonTables.push({
                            tableId: tId,
                            tableName: mergedTable.name || (typeof getTableName === 'function' ? getTableName(tId) : `Table ${tId}`),
                            itemName: mergedTable.lastAddonItemName || '',
                            staffName: mergedTable.addonAddedBy || 'Floor Server',
                            addonAddedAt: nextAddonAt
                        });
                    }
                }

                tablesInfo[tId] = mergedTable;
                _lastPersistedTableState[tId] = {
                    hasItems: mergedTable.items.length > 0,
                    status: mergedTable.status || '',
                    hash: nextHash
                };
                anyApplied = true;
            }

            if (anyApplied) {
                window.tablesInfo = tablesInfo;
                if (typeof idb !== 'undefined' && idb.set) {
                    idb.set('cafe_tables', tablesInfo);
                }
                if (typeof scheduleUIUpdate === 'function') {
                    scheduleUIUpdate({ tables: true });
                } else if (typeof updateAllUI === 'function') {
                    updateAllUI({ tables: true });
                }
                if (isAdminOrCashier && newlyReadyTables.length > 0) {
                    newlyReadyTables.forEach((t) => {
                        if (typeof triggerBillingReadyAlert === 'function') {
                            triggerBillingReadyAlert(t.tableId, t.tableName, t.staffName);
                        } else if (typeof showToast === 'function') {
                            showToast(`🔔 ${t.tableName} is Ready for Billing! (${t.staffName})`, 'info');
                        }
                    });
                }
                if (isAdminOrCashier && newlyAddonTables.length > 0 && typeof triggerItemAddedAlert === 'function') {
                    newlyAddonTables.forEach((t) => {
                        triggerItemAddedAlert(t.tableId, t.tableName, t.itemName, t.staffName, t.addonAddedAt, { skipSyncUI: true });
                    });
                }
            }
        }, (err) => {
            if (firestoreTablesUnsubscribe) {
                try { firestoreTablesUnsubscribe(); } catch (_) {}
                firestoreTablesUnsubscribe = null;
            }
            console.debug('[Firestore] tables subcollection listener fallback to root doc:', err?.message || err);
        });
        return firestoreTablesUnsubscribe;
    } catch (err) {
        console.debug('Error attaching tables subcollection listener:', err);
        return null;
    }
}
window.subscribeTablesCloudListener = subscribeTablesCloudListener;

function _computeTableSyncHash(tbl) {
    if (!tbl || typeof tbl !== 'object') return '';
    return JSON.stringify({
        id: tbl.id || '',
        items: tbl.items || [],
        status: tbl.status || '',
        tableSessionId: tbl.tableSessionId || '',
        orderId: tbl.orderId || '',
        clearedSessionId: tbl.clearedSessionId || '',
        lastOrderId: tbl.lastOrderId || '',
        clearedAt: tbl.clearedAt || 0,
        readyForBillingBy: tbl.readyForBillingBy || '',
        readyForBillingTime: tbl.readyForBillingTime || 0,
        addonAddedAt: tbl.addonAddedAt || 0,
        addonAddedBy: tbl.addonAddedBy || '',
        lastAddonItemName: tbl.lastAddonItemName || '',
        customer: tbl.customer || '',
        customerPhone: tbl.customerPhone || '',
        discount: tbl.discount || null,
        cartDiscount: tbl.cartDiscount || 0,
        notes: tbl.notes || '',
        name: tbl.name || '',
        guestCount: tbl.guestCount || 0,
        kotPrintedMap: tbl.kotPrintedMap || null
    });
}

let firestoreMenuMetaUnsubscribe = null;

function subscribeMenuMetaCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreDoc || !window.firestoreOnSnapshot) return null;
    if (firestoreMenuMetaUnsubscribe) {
        try { firestoreMenuMetaUnsubscribe(); } catch(e) {}
        firestoreMenuMetaUnsubscribe = null;
    }
    try {
        const storeCode = targetStoreCode || getActiveStoreIdentifier();
        if (typeof storeCode !== 'string' || !/^[A-Za-z0-9_-]{2,64}$/.test(storeCode) || /^__.*__$/.test(storeCode)) return null;

        const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
        const metaDocRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode, 'menu_meta', 'version');
        if (!metaDocRef) return null;

        firestoreMenuMetaUnsubscribe = window.firestoreOnSnapshot(metaDocRef, (snap) => {
            if (snap.exists()) {
                const meta = snap.data();
                const incomingVer = Number(meta.version || 0);
                const localVer = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 0);

                if (incomingVer > localVer) {
                    console.log(`⚡ [MenuMeta] New menu version detected: v${incomingVer} (local: v${localVer}). Syncing bundled menu...`);
                    syncBundledMenuFromCloud(storeCode, incomingVer);
                }
            }
        }, (err) => {
            // Silently fall back if subcollection listener is restricted or quota paused
            console.debug('[Firestore] menu_meta listener notice:', err?.message || err);
            firestoreMenuMetaUnsubscribe = null;
        });
        return firestoreMenuMetaUnsubscribe;
    } catch (err) {
        console.debug('Error attaching menu_meta listener:', err);
        return null;
    }
}
window.subscribeMenuMetaCloudListener = subscribeMenuMetaCloudListener;

let firestoreInventoryStockUnsubscribe = null;

function _applyRealtimeStockLevelsToLocalMenu(levelsObj, itemTimestampsObj = null, fallbackTsMs = 0) {
    if (!levelsObj || typeof levelsObj !== 'object' || !Array.isArray(menuItems) || menuItems.length === 0) return false;
    const _isSetVal = (v) => v !== undefined && v !== null && typeof v !== 'boolean' && !(typeof v === 'string' && v.trim() === '');
    const _parseTsMs = (val) => {
        if (!_isSetVal(val)) return 0;
        const n = Number(val);
        if (Number.isFinite(n) && n > 0) return n;
        if (typeof val === 'string') {
            const parsed = Date.parse(val);
            if (!Number.isNaN(parsed) && parsed > 0) return parsed;
        }
        return 0;
    };
    const safeFallbackTs = _parseTsMs(fallbackTsMs);
    let changed = false;
    let metadataUpdated = false;
    menuItems = menuItems.map(m => {
        if (!m || m.id === undefined || m.trackStock !== true) return m;
        const k = String(m.id);
        if (!Object.prototype.hasOwnProperty.call(levelsObj, k)) return m;
        const rawNext = levelsObj[k];
        if (!_isSetVal(rawNext)) return m;
        const nextQty = Number(rawNext);
        if (!Number.isFinite(nextQty) || nextQty < 0) return m;
        const rawItemTs = (itemTimestampsObj && Object.prototype.hasOwnProperty.call(itemTimestampsObj, k))
            ? _parseTsMs(itemTimestampsObj[k])
            : 0;
        const perItemTs = rawItemTs > 0 ? rawItemTs : safeFallbackTs;
        const localStockUpdatedMs = _parseTsMs(m.stockUpdatedAt);
        if (localStockUpdatedMs > 0 && (perItemTs === 0 || localStockUpdatedMs > perItemTs)) return m;
        const hasValidStockQty = _isSetVal(m.stockQty) && Number.isFinite(Number(m.stockQty)) && Number(m.stockQty) >= 0;
        const rawCur = hasValidStockQty ? m.stockQty : m.stock;
        const curQty = _isSetVal(rawCur) ? Number(rawCur) : NaN;
        if (hasValidStockQty && curQty === nextQty) {
            if (perItemTs > localStockUpdatedMs) {
                metadataUpdated = true;
                return { ...m, stockUpdatedAt: perItemTs };
            }
            return m;
        }
        changed = true;
        return { ...m, stockQty: nextQty, stock: nextQty, stockUpdatedAt: perItemTs || Date.now() };
    });
    if (changed || metadataUpdated) {
        window.menuItems = menuItems;
        if (typeof idb !== 'undefined' && idb && typeof idb.set === 'function') {
            idb.set('cafe_menu', menuItems);
        }
    }
    if (changed) {
        if (typeof scheduleUIUpdate === 'function') {
            scheduleUIUpdate({ menu: true });
        } else {
            if (typeof renderMenuUI === 'function') renderMenuUI();
            if (typeof renderMenuCatalogUI === 'function') renderMenuCatalogUI();
            if (typeof syncMenuUIQuantities === 'function') syncMenuUIQuantities();
        }
    }
    return changed;
}

function subscribeInventoryStockListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreDoc || !window.firestoreOnSnapshot) return null;
    if (firestoreInventoryStockUnsubscribe) {
        try { firestoreInventoryStockUnsubscribe(); } catch (e) {}
        firestoreInventoryStockUnsubscribe = null;
    }
    try {
        const storeCode = targetStoreCode || getActiveStoreIdentifier();
        if (typeof storeCode !== 'string' || !/^[A-Za-z0-9_-]{2,64}$/.test(storeCode) || /^__.*__$/.test(storeCode)) return null;
        const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
        const stockDocRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode, 'inventory_stock', 'levels');
        if (!stockDocRef) return null;

        firestoreInventoryStockUnsubscribe = window.firestoreOnSnapshot(stockDocRef, (snap) => {
            if (!snap || !snap.exists || !snap.exists()) return;
            const d = snap.data() || {};
            const fallbackTs = Date.parse(d.updatedAt || 0) || 0;
            _applyRealtimeStockLevelsToLocalMenu(d.levels, d.itemTimestamps, fallbackTs);
        }, (err) => {
            console.debug('[Firestore] inventory_stock listener notice:', err?.message || err);
            firestoreInventoryStockUnsubscribe = null;
        });
        return firestoreInventoryStockUnsubscribe;
    } catch (err) {
        console.debug('Error attaching inventory_stock listener:', err);
        return null;
    }
}
window.subscribeInventoryStockListener = subscribeInventoryStockListener;

let firestoreKotsUnsubscribe = null;

function subscribeKotsCloudListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreCollection || !window.firestoreOnSnapshot) return null;
    if (!_isFirebaseAuthReadyForListeners()) return null;
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true')) return null;
    const resolvedCode = targetStoreCode || (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : '');
    if (typeof resolvedCode !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(resolvedCode) || /^__.*__$/.test(resolvedCode)) return null;
    if (firestoreKotsUnsubscribe) {
        try { firestoreKotsUnsubscribe(); } catch (e) {}
        firestoreKotsUnsubscribe = null;
    }
    try {
        const kotsColRef = getStoreSubcollectionRef('kots', resolvedCode);
        if (!kotsColRef) return null;

        let queryTarget = kotsColRef;
        if (typeof window.firestoreQuery === 'function' && typeof window.firestoreLimit === 'function') {
            try {
                queryTarget = (typeof window.firestoreOrderBy === 'function')
                    ? window.firestoreQuery(kotsColRef, window.firestoreOrderBy('updatedAt', 'desc'), window.firestoreLimit(50))
                    : window.firestoreQuery(kotsColRef, window.firestoreLimit(50));
            } catch (_) {
                queryTarget = kotsColRef;
            }
        }

        let isInitialKotSnap = true;
        const handleKotsSnap = (snap) => {
            const remoteKots = [];
            snap.forEach((docSnap) => {
                const d = docSnap.data() || {};
                remoteKots.push({ id: docSnap.id, kot_id: d.kot_id || docSnap.id, ...d });
            });
            try {
                const rawPrev = localStorage.getItem('billnaw_active_kots');
                const prevList = rawPrev ? JSON.parse(rawPrev) : [];
                const prevIds = new Set((Array.isArray(prevList) ? prevList : []).map(k => k && (k.kot_id || k.id)).filter(Boolean));
                const mergedKots = (typeof _mergeActiveKotsList === 'function')
                    ? _mergeActiveKotsList(prevList, remoteKots)
                    : remoteKots;
                const nextJson = JSON.stringify(mergedKots);
                const hadPrevLocalKots = prevIds.size > 0;
                if (rawPrev !== nextJson) {
                    const hasNewTicket = mergedKots.some(k => k && !prevIds.has(k.kot_id || k.id) && String(k.status || '').toUpperCase() === 'PENDING');
                    localStorage.setItem('billnaw_active_kots', nextJson);
                    if (hasNewTicket && (!isInitialKotSnap || hadPrevLocalKots) && typeof playKdsAudioChime === 'function') {
                        try { playKdsAudioChime(); } catch (_) {}
                    }
                    if (typeof scheduleUIUpdate === 'function') {
                        scheduleUIUpdate({ kots: true });
                    } else if (typeof updateAllUI === 'function') {
                        updateAllUI({ kots: true });
                    }
                }
                lastCloudSyncTime = Date.now();
                if (typeof setCloudSyncStatus === 'function') setCloudSyncStatus('synced', 'Real-Time Synced');
                window.dispatchEvent(new CustomEvent('billnaw:kots-updated', { detail: { kots: mergedKots } }));
            } catch (kotErr) {
                console.warn('[KDS Sync] Subcollection KOT update notice:', kotErr);
            } finally {
                isInitialKotSnap = false;
            }
        };

        firestoreKotsUnsubscribe = window.firestoreOnSnapshot(queryTarget, handleKotsSnap, (err) => {
            console.debug('[Firestore] kots listener notice:', err?.message || err);
            firestoreKotsUnsubscribe = null;
            const isPermErr = Boolean(err && (err.code === 'permission-denied' || err.code === 'unauthenticated'));
            if (!isPermErr && typeof runBackgroundHealthCheck === 'function') {
                try { runBackgroundHealthCheck(true, { preferRest: true }); } catch (_) {}
            }
        });
        return firestoreKotsUnsubscribe;
    } catch (err) {
        console.debug('Error attaching kots listener:', err);
        return null;
    }
}
window.subscribeKotsCloudListener = subscribeKotsCloudListener;

let firestoreLiveMetaUnsubscribe = null;
let _lastSeenLiveMetaVersions = {};
let _selfBumpedLiveMetaVersions = {};
let _liveMetaSyncTimer = null;
let _pendingLiveMetaRefreshOpts = null;

function subscribeLiveMetaListener(targetStoreCode = null) {
    if (!window.firestoreDB || !window.firestoreDoc || !window.firestoreOnSnapshot) return null;
    if (!_isFirebaseAuthReadyForListeners()) return null;
    if ((typeof window !== 'undefined' && window.isTerminalLocked) || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true')) return null;
    if (firestoreLiveMetaUnsubscribe) {
        try { firestoreLiveMetaUnsubscribe(); } catch (e) {}
        firestoreLiveMetaUnsubscribe = null;
    }
    try {
        const storeCode = targetStoreCode || getActiveStoreIdentifier();
        if (typeof storeCode !== 'string' || !/^[A-Za-z0-9_-]{3,64}$/.test(storeCode) || /^__.*__$/.test(storeCode)) return null;
        const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
        const liveMetaRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode, 'settings', 'live_meta');
        if (!liveMetaRef) return null;

        const ALL_META_KEYS = ['profileVersion', 'subVersion', 'customersVersion', 'khataVersion', 'expensesVersion', 'voidVersion'];
        const LIGHT_META_KEYS = ['profileVersion', 'subVersion'];
        const zeroState = () => ({
            profileVersion: 0,
            subVersion: 0,
            customersVersion: 0,
            khataVersion: 0,
            expensesVersion: 0,
            voidVersion: 0
        });

        firestoreLiveMetaUnsubscribe = window.firestoreOnSnapshot(liveMetaRef, (snap) => {
            const normKey = String(storeCode).trim().toUpperCase();
            if (!snap || !snap.exists || !snap.exists()) {
                // Record zero baseline when doc does not exist yet so the very first mutation creating live_meta (e.g. REVOKED/PAUSED/void) triggers a pull!
                if (!_lastSeenLiveMetaVersions[normKey]) {
                    _lastSeenLiveMetaVersions[normKey] = zeroState();
                }
                return;
            }
            const d = snap.data() || {};
            const prev = _lastSeenLiveMetaVersions[normKey];
            const nextState = {};
            for (const k of ALL_META_KEYS) {
                nextState[k] = Number(d[k] || 0);
            }
            if (!prev) {
                _lastSeenLiveMetaVersions[normKey] = nextState;
                return;
            }

            const activeStaffObj = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
            const rawRole = (activeStaffObj && activeStaffObj.role) ? String(activeStaffObj.role) : '';
            const normRole = (typeof normalizeRole === 'function' ? normalizeRole(rawRole) : rawRole);
            const isMaster = (typeof isMasterTerminal === 'function' && isMasterTerminal()) || (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true');
            const isBillingOrAdmin = isMaster || normRole === 'Admin' || normRole === 'Manager' || normRole === 'Owner' || normRole === 'Cashier';
            const watchedKeys = isBillingOrAdmin ? ALL_META_KEYS : LIGHT_META_KEYS;

            let shouldSync = false;
            let didVoidBump = false;
            let maxBumpedMetaVersion = 0;
            const updatedBaseline = { ...prev };
            const selfBumped = (typeof _selfBumpedLiveMetaVersions !== 'undefined' && _selfBumpedLiveMetaVersions[normKey])
                ? _selfBumpedLiveMetaVersions[normKey]
                : null;
            for (const k of watchedKeys) {
                const nextVal = nextState[k];
                if (nextVal > Number(prev[k] || 0)) {
                    // Exact-match self-echo suppression: skip redundant REST pull for our own mutation
                    // while NEVER suppressing subVersion (always enforce instant lock/plan updates)
                    // and NEVER suppressing a strictly newer peer bump (nextVal > selfTs).
                    const selfTs = (k !== 'subVersion' && selfBumped) ? Number(selfBumped[k] || 0) : 0;
                    if (selfTs > 0 && nextVal === selfTs) {
                        updatedBaseline[k] = nextVal;
                        continue;
                    }
                    shouldSync = true;
                    if (nextVal > maxBumpedMetaVersion) maxBumpedMetaVersion = nextVal;
                    if (k === 'voidVersion') didVoidBump = true;
                }
                updatedBaseline[k] = nextVal;
            }
            _lastSeenLiveMetaVersions[normKey] = updatedBaseline;
            if (!shouldSync) return;

            if (_liveMetaSyncTimer) {
                clearTimeout(_liveMetaSyncTimer);
                _liveMetaSyncTimer = null;
            }
            const refreshOpts = {
                bypassRealtimeSkip: true,
                preferRest: true,
                ...(maxBumpedMetaVersion > 0 ? { metaVersion: maxBumpedMetaVersion } : {}),
                ...(didVoidBump ? { hydrateInvoices: true } : {})
            };
            const jitterMs = 300 + Math.floor(Math.random() * 500);
            _liveMetaSyncTimer = setTimeout(() => {
                _liveMetaSyncTimer = null;
                if (typeof _isBgSyncRunning !== 'undefined' && _isBgSyncRunning) {
                    const prevPending = _pendingLiveMetaRefreshOpts || {};
                    const mergedMetaVer = Math.max(Number(prevPending.metaVersion || 0), Number(refreshOpts.metaVersion || 0));
                    _pendingLiveMetaRefreshOpts = {
                        ...prevPending,
                        ...refreshOpts,
                        ...(mergedMetaVer > 0 ? { metaVersion: mergedMetaVer } : {}),
                        hydrateInvoices: Boolean(prevPending.hydrateInvoices || refreshOpts.hydrateInvoices)
                    };
                    return;
                }
                if (typeof runBackgroundHealthCheck === 'function') {
                    runBackgroundHealthCheck(true, refreshOpts);
                }
            }, jitterMs);
        }, (err) => {
            console.debug('[Firestore] live_meta listener notice:', err?.message || err);
            firestoreLiveMetaUnsubscribe = null;
        });
        return firestoreLiveMetaUnsubscribe;
    } catch (err) {
        console.debug('Error attaching live_meta listener:', err);
        return null;
    }
}
window.subscribeLiveMetaListener = subscribeLiveMetaListener;

async function syncBundledMenuFromCloud(storeCode, expectedVersion = null) {
    if (!storeCode) return;
    try {
        if (window.firestoreDB && window.firestoreDoc && window.firestoreGetDoc) {
            const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
            const storeRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode);
            try {
                const snap = await window.firestoreGetDoc(storeRef);
                if (snap && snap.exists()) {
                    const data = snap.data();
                    const docVer = Number(data?.menuVersion || 0);
                    // Guard against stale cache: Only accept snapshot if it matches or exceeds expectedVersion.
                    // If docVer < expectedVersion, SDK returned a stale cached doc!
                    if (Array.isArray(data?.menu) && (!expectedVersion || docVer >= Number(expectedVersion))) {
                        const resolvedVer = Math.max(Number(expectedVersion || 0), docVer) || expectedVersion || docVer;
                        handleRemoteFirestoreUpdate({
                            menu: data.menu,
                            menuVersion: resolvedVer,
                            deletedMenuIds: data.deletedMenuIds,
                            deletedMenuNames: data.deletedMenuNames,
                            categories: data.categories
                        });
                        return;
                    }
                }
            } catch (sdkErr) {
                console.debug("[MenuSync] SDK getDoc deferred:", sdkErr?.message);
            }
        }
        // Fallback to server REST endpoint (1 single HTTP fetch, live server state)
        const res = await fetch(`/api/sync/store-data?storeCode=${encodeURIComponent(storeCode)}`);
        if (res.ok) {
            const data = await res.json();
            if (data && Array.isArray(data.menu)) {
                const resolvedVer = Math.max(Number(expectedVersion || 0), Number(data.menuVersion || 0)) || expectedVersion || data.menuVersion;
                handleRemoteFirestoreUpdate({
                    menu: data.menu,
                    menuVersion: resolvedVer,
                    deletedMenuIds: data.deletedMenuIds,
                    deletedMenuNames: data.deletedMenuNames,
                    categories: data.categories
                });
            }
        }
    } catch(err) {
        console.warn("[MenuSync] Error fetching bundled menu:", err);
    }
}
window.syncBundledMenuFromCloud = syncBundledMenuFromCloud;

function _resolveBackendSyncContext(explicitStoreCode = null) {
    const storeCode = explicitStoreCode ||
        (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
        (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')) : null) ||
        (typeof shopProfile !== 'undefined' && shopProfile ? (shopProfile.storeCode || shopProfile.id) : null) ||
        '';
    const cleanCode = String(storeCode || '').trim();
    const isDemo = (typeof window !== 'undefined' && window.IS_DEMO_MODE === true) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'demo');
    let activeToken = '';
    try {
        activeToken = (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_auth_token') : '') ||
                      (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_auth_token') : '') || '';
    } catch (_) {}
    const headers = {
        'Content-Type': 'application/json',
        'x-shop-id': cleanCode,
        'x-store-code': cleanCode
    };
    if (activeToken) {
        headers['Authorization'] = 'Bearer ' + activeToken;
        headers['x-auth-token'] = activeToken;
    }
    return { storeCode: cleanCode, isDemo, activeToken, headers };
}

async function dispatchBackendDeviceSync(action = 'register', devicePayload = {}) {
    try {
        const payloadObj = (devicePayload && typeof devicePayload === 'object' && !Array.isArray(devicePayload)) ? devicePayload : {};
        const { storeCode, isDemo, headers } = _resolveBackendSyncContext(payloadObj.storeCode || null);
        if (!storeCode || (isDemo && !headers['x-auth-token']) || typeof fetch !== 'function') {
            return { success: false, skipped: true };
        }
        const cleanAction = String(action || 'register').trim() || 'register';
        const body = {
            ...payloadObj,
            storeCode,
            action: cleanAction,
            deviceId: payloadObj.deviceId || payloadObj.id || '',
            device: payloadObj
        };
        const res = await fetch('/api/devices/sync', {
            method: 'POST',
            headers,
            body: JSON.stringify(body)
        });
        let respJson = null;
        if (res && typeof res.json === 'function') {
            try { respJson = await res.json(); } catch (_) {}
        }
        return {
            ...(respJson && typeof respJson === 'object' ? respJson : {}),
            success: Boolean(res && res.ok && (!respJson || respJson.success !== false)),
            status: res ? Number(res.status || 0) : 0
        };
    } catch (err) {
        console.warn('[DeviceSync] Backend device sync notice:', err?.message || err);
        return { success: false, error: err?.message || 'Device sync failed' };
    }
}
if (typeof window !== 'undefined') window.dispatchBackendDeviceSync = dispatchBackendDeviceSync;

function _billnawStaffTokenMatchesTarget(token, targetStaffId) {
    if (!token || targetStaffId === undefined || targetStaffId === null || String(targetStaffId).trim() === '') {
        return true;
    }
    const parts = String(token).split('.');
    if (parts.length !== 3) return true;
    try {
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        const decoded = JSON.parse(atob(padded));
        if (!decoded || typeof decoded !== 'object') return true;
        const roleNorm = String(decoded.role || '').trim().toLowerCase();
        if (roleNorm === 'admin' || roleNorm === 'owner' || roleNorm === 'superadmin') return true;
        if (decoded.staffId === undefined || decoded.staffId === null || String(decoded.staffId).trim() === '') {
            return true;
        }
        return String(decoded.staffId).trim() === String(targetStaffId).trim();
    } catch (_) {
        return true;
    }
}
if (typeof window !== 'undefined') window._billnawStaffTokenMatchesTarget = _billnawStaffTokenMatchesTarget;

async function dispatchBackendSessionSync(action = 'upsert', sessionPayload = {}) {
    try {
        const payloadObj = (sessionPayload && typeof sessionPayload === 'object' && !Array.isArray(sessionPayload)) ? sessionPayload : {};
        let syncCtx = _resolveBackendSyncContext(payloadObj.storeCode || null);
        if (!syncCtx.storeCode || (syncCtx.isDemo && !syncCtx.headers['x-auth-token']) || typeof fetch !== 'function') {
            return { success: false, skipped: true };
        }
        const cleanAction = String(action || 'upsert').trim() || 'upsert';
        const lowerAction = cleanAction.toLowerCase();
        if (lowerAction !== 'remote_lock') {
            if (typeof window !== 'undefined' && window._staffTokenInFlightPromise) {
                try { await Promise.resolve(window._staffTokenInFlightPromise).catch(() => null); } catch (_) {}
                const refreshedCtx = _resolveBackendSyncContext(payloadObj.storeCode || null);
                if (!refreshedCtx.storeCode || refreshedCtx.storeCode !== syncCtx.storeCode || (refreshedCtx.isDemo && !refreshedCtx.headers['x-auth-token']) || (!refreshedCtx.isDemo && !refreshedCtx.activeToken)) {
                    return { success: false, skipped: true };
                }
                syncCtx = refreshedCtx;
            }
            let activeStaffTok = '';
            try {
                activeStaffTok = (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_staff_token') : '') ||
                    (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_staff_token') : '') || '';
            } catch (_) {}
            const targetStaffId = payloadObj.staffId ?? payloadObj.session?.staffId;
            if (!_billnawStaffTokenMatchesTarget(activeStaffTok, targetStaffId)) {
                return { success: false, skipped: true, status: 403, reason: 'STAFF_TOKEN_MISMATCH' };
            }
        }
        const { storeCode, headers } = syncCtx;
        const body = {
            ...payloadObj,
            storeCode,
            action: cleanAction,
            sessionId: payloadObj.sessionId || payloadObj.id || '',
            session: payloadObj
        };
        const res = await fetch('/api/sessions/sync', {
            method: 'POST',
            headers,
            body: JSON.stringify(body)
        });
        let respJson = null;
        if (res && typeof res.json === 'function') {
            try { respJson = await res.json(); } catch (_) {}
        }
        return {
            ...(respJson && typeof respJson === 'object' ? respJson : {}),
            success: Boolean(res && res.ok && (!respJson || respJson.success !== false)),
            status: res ? Number(res.status || 0) : 0
        };
    } catch (err) {
        console.warn('[SessionSync] Backend session sync notice:', err?.message || err);
        return { success: false, error: err?.message || 'Session sync failed' };
    }
}
if (typeof window !== 'undefined') window.dispatchBackendSessionSync = dispatchBackendSessionSync;

async function syncDeviceRecordToCloud(deviceRecord, targetStoreCode = null) {
    if (!deviceRecord || !deviceRecord.deviceId) return;
    try {
        if (typeof idb !== 'undefined' && idb.set) {
            try {
                await idb.set('billnaw_device_' + deviceRecord.deviceId, deviceRecord);
            } catch (err) {
                console.warn('IndexedDB defer:', err.message);
            }
        }
        const payload = {
            ...deviceRecord,
            ...(targetStoreCode ? { storeCode: targetStoreCode } : {}),
            lastSeenAt: new Date().toISOString()
        };
        const action = deviceRecord.action || (deviceRecord.status === 'PENDING' ? 'pair_request' : 'register');
        await dispatchBackendDeviceSync(action, payload);
    } catch (e) {
        console.warn('syncDeviceRecordToCloud offline fallback:', e.message);
    }
}
window.syncDeviceRecordToCloud = syncDeviceRecordToCloud;

async function syncSessionRecordToCloud(sessionRecord, targetStoreCode = null) {
    if (!sessionRecord || !sessionRecord.sessionId) return;
    try {
        if (typeof idb !== 'undefined' && idb.set) {
            try {
                await idb.set('billnaw_session_' + sessionRecord.sessionId, sessionRecord);
            } catch (err) {
                console.warn('IndexedDB defer:', err.message);
            }
        }
        const payload = {
            ...sessionRecord,
            ...(targetStoreCode ? { storeCode: targetStoreCode } : {}),
            lastActiveAt: new Date().toISOString()
        };
        const action = sessionRecord.action || (
            (sessionRecord.status === 'LOCKED' || sessionRecord.isLocked === true) ? 'remote_lock' :
            (sessionRecord.status === 'ENDED' ? 'end' : 'upsert')
        );
        await dispatchBackendSessionSync(action, payload);
    } catch (e) {
        console.warn('syncSessionRecordToCloud offline fallback:', e.message);
    }
}
window.syncSessionRecordToCloud = syncSessionRecordToCloud;

async function syncStaffRecordToCloud(staffRecord, targetStoreCode = null) {
    if (!staffRecord || (!staffRecord.id && !staffRecord.staffId)) return;
    const storeCode = targetStoreCode || (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (shopProfile && shopProfile.storeCode) || null;
    if (!storeCode) return;
    const safeStaffRecord = sanitizeStaffRecordForCloud(staffRecord);
    try {
        if (typeof idb !== 'undefined' && idb.set) {
            try {
                await idb.set('cafe_staff', staffList);
            } catch (err) {
                console.warn('IndexedDB defer:', err.message);
            }
        }
    } catch (e) {
        console.warn('syncStaffRecordToCloud offline fallback:', e.message);
    }

    // High-Reliability Admin SDK Backend REST Sync (no direct client Firestore /staff write)
    try {
        let activeToken = '';
        try {
            activeToken = (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_auth_token') : '') ||
                          (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_auth_token') : '') || '';
        } catch (_) {}
        const syncHeaders = { 'Content-Type': 'application/json', 'x-shop-id': storeCode, 'x-store-code': storeCode };
        if (activeToken) {
            syncHeaders['Authorization'] = 'Bearer ' + activeToken;
            syncHeaders['x-auth-token'] = activeToken;
        }
        if (typeof fetch === 'function') {
            await fetch('/api/sync/staff', {
                method: 'POST',
                headers: syncHeaders,
                body: JSON.stringify({ storeCode, staff: [{ ...safeStaffRecord, storeCode }] })
            }).catch(() => {});
        }
    } catch (e) {}
}
window.syncStaffRecordToCloud = syncStaffRecordToCloud;

let lastSubscribedStoreCode = null;
let lastSubscribedWasBillingRole = null;
let lastSubscribedWasRootDoc = null;
let lastSubscribedWasLocked = null;

function attachFirestoreListener(targetStoreCode = null) {
    if (targetStoreCode && typeof targetStoreCode === 'string') {
        const cleanTargetCode = targetStoreCode.trim();
        if (cleanTargetCode && !cleanTargetCode.startsWith('..') && !cleanTargetCode.includes('/')) {
            try { localStorage.setItem('billnaw_store_code', cleanTargetCode); } catch(e) {}
        }
        myClientID = cleanTargetCode;
        window.myClientID = myClientID;
    }

    const activeStoreCode = targetStoreCode || getActiveStoreIdentifier();

    // Determine station profile & role to prevent multi-device snapshot storms
    const isMaster = (typeof isMasterTerminal === 'function') ? isMasterTerminal() : (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true');
    const stationProfile = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_station_profile') || '') : '';
    const activeStaffObj = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const isTerminalCurrentlyLocked = (typeof window !== 'undefined' && window.isTerminalLocked) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true');

    // Role-first precedence: unlocked staff takes precedence over cached station profile
    let activeRoleNorm = '';
    if (!isTerminalCurrentlyLocked && activeStaffObj && activeStaffObj.role) {
        activeRoleNorm = (typeof normalizeRole === 'function' ? normalizeRole(activeStaffObj.role) : activeStaffObj.role);
    } else if (stationProfile === 'KDS') {
        activeRoleNorm = 'Kitchen Chef';
    } else if (stationProfile === 'WAITER_MOBILE') {
        activeRoleNorm = 'Floor Server';
    } else {
        // Fail-closed locked terminal: never default to Admin. Master defaults to Cashier, secondary defaults to Floor Server.
        activeRoleNorm = isMaster ? 'Cashier' : 'Floor Server';
    }

    const isAdminOrManager = (activeRoleNorm === 'Admin' || activeRoleNorm === 'Manager' || activeRoleNorm === 'Owner');
    const isKdsStation = (activeRoleNorm === 'Kitchen Chef' || activeRoleNorm === 'Chef' || (!activeRoleNorm && stationProfile === 'KDS'));
    const isFloorServerStation = (activeRoleNorm === 'Floor Server' || activeRoleNorm === 'Server' || activeRoleNorm === 'Waiter' || (!activeRoleNorm && stationProfile === 'WAITER_MOBILE'));
    const isBillingRole = !isTerminalCurrentlyLocked && (isMaster || isAdminOrManager || (activeRoleNorm === 'Cashier'));
    const hasDecoupledSubcollectionListeners = Boolean(window.firestoreCollection && window.firestoreDoc);
    const needsKotsListener = !isTerminalCurrentlyLocked && (isBillingRole || isKdsStation);
    const needsLiveMetaListener = !isTerminalCurrentlyLocked;
    // FinOps Phase 2: All unlocked stations stream from tiny subcollection listeners (tables, kots, invoices, live_meta, menu_meta, inventory_stock, staff, devices, sessions)
    // instead of the monolithic ~121 KiB root storeDoc. Keep root fallback only if subcollection helpers are absent or explicitly forced.
    const needsRootStoreDoc = !isTerminalCurrentlyLocked && (isBillingRole || isKdsStation) && (!hasDecoupledSubcollectionListeners || (typeof window !== 'undefined' && window.__BILLNAW_FORCE_ROOT_LISTENER__ === true));

    // Guard against rapid duplicate listener thrashing on the exact same store & role configuration
    const canStoreData = (typeof canAccessStoreData !== 'function') || canAccessStoreData();
    const roleStateUnchanged = (
        lastSubscribedStoreCode === activeStoreCode &&
        lastSubscribedWasBillingRole === isBillingRole &&
        lastSubscribedWasRootDoc === needsRootStoreDoc &&
        lastSubscribedWasLocked === isTerminalCurrentlyLocked &&
        firestoreDevicesUnsubscribe &&
        (isTerminalCurrentlyLocked || isKdsStation || !window.firestoreCollection || Boolean(firestoreTablesUnsubscribe)) &&
        (isTerminalCurrentlyLocked || isKdsStation || !window.firestoreDoc || Boolean(firestoreMenuMetaUnsubscribe)) &&
        (isTerminalCurrentlyLocked || isKdsStation || !window.firestoreDoc || Boolean(firestoreInventoryStockUnsubscribe)) &&
        (!needsKotsListener || !window.firestoreCollection || (typeof firestoreKotsUnsubscribe !== 'undefined' && Boolean(firestoreKotsUnsubscribe))) &&
        (!needsLiveMetaListener || !window.firestoreDoc || (typeof firestoreLiveMetaUnsubscribe !== 'undefined' && Boolean(firestoreLiveMetaUnsubscribe))) &&
        (!canStoreData || !window.firestoreCollection || Boolean(firestoreSessionsUnsubscribe)) &&
        (isTerminalCurrentlyLocked || !canStoreData || !window.firestoreCollection || Boolean(firestoreStaffUnsubscribe)) &&
        (!needsRootStoreDoc || firestoreUnsubscribe)
    );

    if (roleStateUnchanged) {
        return;
    }

    if (!window.firestoreDB || !window.firestoreDoc || !window.firestoreOnSnapshot) {
        setCloudSyncStatus('offline', 'Offline (Local)');
        return;
    }

    // Avoid attaching tenant listeners before Firebase Auth hydrates (prevents permission-denied warnings
    // on initial boot & staff switch). onAuthStateChanged() calls attachFirestoreListener() once signed in.
    if (!_isFirebaseAuthReadyForListeners()) {
        if (isTerminalCurrentlyLocked) {
            setCloudSyncStatus('offline', 'PIN Locked');
        } else {
            setCloudSyncStatus('syncing', 'Authenticating Cloud...');
        }
        return;
    }

    lastSubscribedStoreCode = activeStoreCode;
    lastSubscribedWasBillingRole = isBillingRole;
    lastSubscribedWasRootDoc = needsRootStoreDoc;
    lastSubscribedWasLocked = isTerminalCurrentlyLocked;

    if (firestoreUnsubscribe) {
        try { firestoreUnsubscribe(); } catch(e) {}
        firestoreUnsubscribe = null;
    }

    // 🔒 F6: ZERO-STORE-DATA GATE INTERCEPT
    if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) {
        console.warn('[ZeroStoreDataGate] Device status: ' + (typeof getDeviceStatus === 'function' ? getDeviceStatus() : 'PENDING') + '. Suspending store data sync.');
        // Ensure store business arrays remain empty
        menuItems = [];
        window.menuItems = menuItems;
        orderHistory = [];
        customersList = [];
        dailyExpenses = [];
        tablesInfo = {};
        if (typeof window !== 'undefined' && typeof window.resetKhataState === 'function') window.resetKhataState();
        else if (typeof window !== 'undefined') window.khataList = [];
        // Secondary terminal MUST still listen to devices collection to receive pairing approval
        subscribeDevicesCloudListener(targetStoreCode);
        setCloudSyncStatus('offline', 'Awaiting Pairing Approval');
        return;
    }

    setCloudSyncStatus('syncing', 'Connecting Cloud...');
    try {
        const storeDocRef = getStoreDocRef(targetStoreCode);
        if (!storeDocRef) {
            setCloudSyncStatus('offline', 'Offline (Local)');
            return;
        }

        // Universal control-plane listeners (devices + sessions) stay active even when locked for remote revocation/approval
        subscribeDevicesCloudListener(targetStoreCode);
        subscribeSessionsCloudListener(targetStoreCode);

        if (isTerminalCurrentlyLocked) {
            if (firestoreStaffUnsubscribe) { try { firestoreStaffUnsubscribe(); } catch (_) {} firestoreStaffUnsubscribe = null; }
            if (firestoreTablesUnsubscribe) { try { firestoreTablesUnsubscribe(); } catch (_) {} firestoreTablesUnsubscribe = null; }
            if (firestoreMenuMetaUnsubscribe) { try { firestoreMenuMetaUnsubscribe(); } catch (_) {} firestoreMenuMetaUnsubscribe = null; }
            if (firestoreInventoryStockUnsubscribe) { try { firestoreInventoryStockUnsubscribe(); } catch (_) {} firestoreInventoryStockUnsubscribe = null; }
            if (firestoreInvoicesUnsubscribe) { try { firestoreInvoicesUnsubscribe(); } catch (_) {} firestoreInvoicesUnsubscribe = null; }
            if (typeof firestoreKotsUnsubscribe !== 'undefined' && firestoreKotsUnsubscribe) { try { firestoreKotsUnsubscribe(); } catch (_) {} firestoreKotsUnsubscribe = null; }
            if (typeof firestoreLiveMetaUnsubscribe !== 'undefined' && firestoreLiveMetaUnsubscribe) { try { firestoreLiveMetaUnsubscribe(); } catch (_) {} firestoreLiveMetaUnsubscribe = null; }
            if (typeof _liveMetaSyncTimer !== 'undefined' && _liveMetaSyncTimer) { clearTimeout(_liveMetaSyncTimer); _liveMetaSyncTimer = null; }
            setCloudSyncStatus('offline', 'PIN Locked');
            return;
        }

        // Operational subcollection listeners (attached strictly after staff PIN unlock)
        subscribeStaffCloudListener(targetStoreCode);
        if (!isKdsStation) {
            subscribeTablesCloudListener(targetStoreCode);
            subscribeMenuMetaCloudListener(targetStoreCode);
            subscribeInventoryStockListener(targetStoreCode);
        } else {
            if (firestoreTablesUnsubscribe) { try { firestoreTablesUnsubscribe(); } catch (_) {} firestoreTablesUnsubscribe = null; }
            if (firestoreMenuMetaUnsubscribe) { try { firestoreMenuMetaUnsubscribe(); } catch (_) {} firestoreMenuMetaUnsubscribe = null; }
            if (firestoreInventoryStockUnsubscribe) { try { firestoreInventoryStockUnsubscribe(); } catch (_) {} firestoreInventoryStockUnsubscribe = null; }
        }

        if (needsKotsListener && typeof subscribeKotsCloudListener === 'function') {
            subscribeKotsCloudListener(targetStoreCode);
        } else if (typeof firestoreKotsUnsubscribe !== 'undefined' && firestoreKotsUnsubscribe) {
            try { firestoreKotsUnsubscribe(); } catch (_) {}
            firestoreKotsUnsubscribe = null;
        }

        if (needsLiveMetaListener && typeof subscribeLiveMetaListener === 'function') {
            subscribeLiveMetaListener(targetStoreCode);
        } else if (typeof firestoreLiveMetaUnsubscribe !== 'undefined' && firestoreLiveMetaUnsubscribe) {
            try { firestoreLiveMetaUnsubscribe(); } catch (_) {}
            firestoreLiveMetaUnsubscribe = null;
        }

        // Billing / Counter Cashier terminals: listen to decoupled 10-day invoices subcollection
        if (isBillingRole) {
            subscribeInvoicesCloudListener(targetStoreCode);
        } else if (firestoreInvoicesUnsubscribe) {
            try { firestoreInvoicesUnsubscribe(); } catch(_) {}
            firestoreInvoicesUnsubscribe = null;
        }

        // Stations needing root storeDoc (Billing, Admin, Counter, and KDS for live kots: [] and audio chime)
        if (needsRootStoreDoc) {
            if (!firestoreUnsubscribe) {
                firestoreUnsubscribe = window.firestoreOnSnapshot(storeDocRef, (snap) => {
                    if (snap.exists()) {
                        // Skip local optimistic write echoes & confirmed self-writes to avoid redundant full-store re-renders
                        if (snap.metadata && snap.metadata.hasPendingWrites) {
                            return;
                        }
                        const data = snap.data();
                        if (data && data._writerId === _syncClientInstanceId && data.updatedAt && data.updatedAt === _lastSelfWriteUpdatedAt) {
                            lastCloudSyncTime = Date.now();
                            setCloudSyncStatus('synced', 'Real-Time Synced');
                            return;
                        }
                        handleRemoteFirestoreUpdate(data);
                        lastCloudSyncTime = Date.now();
                        setCloudSyncStatus('synced', 'Real-Time Synced');
                    } else {
                        persistAllToFirestore();
                    }
                }, (err) => {
                    const isQuotaError = err && (err.code === 'resource-exhausted' || (err.message && err.message.toLowerCase().includes('quota')));
                    const isPermissionError = err && (err.code === 'permission-denied' || (err.message && err.message.toLowerCase().includes('permission')));
                    if (isQuotaError || isPermissionError) {
                        console.info("⚡ Firestore cloud quota exceeded or permission restricted. Running seamlessly in Local IndexedDB & REST sync mode.");
                        if (firestoreUnsubscribe) {
                            try { firestoreUnsubscribe(); } catch(e) {}
                            firestoreUnsubscribe = null;
                        }
                    } else {
                        console.warn("Firestore onSnapshot error:", err);
                    }
                    setCloudSyncStatus('offline', 'Offline (Local)');
                });
            }
        } else {
            // Pure Floor Server / Waiter Station: prune heavy root listener
            if (firestoreUnsubscribe) {
                try { firestoreUnsubscribe(); } catch(_) {}
                firestoreUnsubscribe = null;
            }
            console.info(`⚡ [Station Sync Optimization] Light delta sync active for ${activeRoleNorm}. Decoupled heavy root storeDoc & invoice snapshots.`);
            setCloudSyncStatus('synced', 'Real-Time Synced');
        }
    } catch (err) {
        console.warn("Error attaching Firestore listener:", err);
        setCloudSyncStatus('offline', 'Offline (Local)');
    }
}
window.attachFirestoreListener = attachFirestoreListener;
window.initFirestoreSync = attachFirestoreListener;

function detachFirestoreListener() {
    lastSubscribedStoreCode = null;
    lastSubscribedWasBillingRole = null;
    lastSubscribedWasRootDoc = null;
    lastSubscribedWasLocked = null;
    if (firestoreUnsubscribe) {
        try { firestoreUnsubscribe(); } catch(e) {}
        firestoreUnsubscribe = null;
    }
    if (firestoreDevicesUnsubscribe) {
        try { firestoreDevicesUnsubscribe(); } catch(e) {}
        firestoreDevicesUnsubscribe = null;
    }
    if (firestoreSessionsUnsubscribe) {
        try { firestoreSessionsUnsubscribe(); } catch(e) {}
        firestoreSessionsUnsubscribe = null;
    }
    if (firestoreStaffUnsubscribe) {
        try { firestoreStaffUnsubscribe(); } catch(e) {}
        firestoreStaffUnsubscribe = null;
    }
    if (firestoreInvoicesUnsubscribe) {
        try { firestoreInvoicesUnsubscribe(); } catch(e) {}
        firestoreInvoicesUnsubscribe = null;
    }
    if (firestoreTablesUnsubscribe) {
        try { firestoreTablesUnsubscribe(); } catch(e) {}
        firestoreTablesUnsubscribe = null;
    }
    if (firestoreMenuMetaUnsubscribe) {
        try { firestoreMenuMetaUnsubscribe(); } catch(e) {}
        firestoreMenuMetaUnsubscribe = null;
    }
    if (firestoreInventoryStockUnsubscribe) {
        try { firestoreInventoryStockUnsubscribe(); } catch(e) {}
        firestoreInventoryStockUnsubscribe = null;
    }
    if (typeof firestoreKotsUnsubscribe !== 'undefined' && firestoreKotsUnsubscribe) {
        try { firestoreKotsUnsubscribe(); } catch(e) {}
        firestoreKotsUnsubscribe = null;
    }
    if (typeof firestoreLiveMetaUnsubscribe !== 'undefined' && firestoreLiveMetaUnsubscribe) {
        try { firestoreLiveMetaUnsubscribe(); } catch(e) {}
        firestoreLiveMetaUnsubscribe = null;
    }
    if (typeof _liveMetaSyncTimer !== 'undefined' && _liveMetaSyncTimer) {
        clearTimeout(_liveMetaSyncTimer);
        _liveMetaSyncTimer = null;
    }
    if (typeof _lastSeenLiveMetaVersions !== 'undefined') {
        _lastSeenLiveMetaVersions = {};
    }
    if (typeof _selfBumpedLiveMetaVersions !== 'undefined') {
        _selfBumpedLiveMetaVersions = {};
    }
    if (typeof _pendingLiveMetaRefreshOpts !== 'undefined') {
        _pendingLiveMetaRefreshOpts = null;
    }
    setCloudSyncStatus('offline', 'Disconnected');
}
window.detachFirestoreListener = detachFirestoreListener;
window.unsubscribeFirestoreListeners = detachFirestoreListener;

if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
    window.addEventListener('firebaseLoaded', () => {
        if (window.auth && window.auth.currentUser) {
            attachFirestoreListener();
        }
        const status = typeof getDeviceStatus === 'function' ? getDeviceStatus() : localStorage.getItem('billnaw_device_status');
        if (status === 'PENDING') {
            const devId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
            const code = localStorage.getItem('billnaw_pairing_code');
            if (devId && code && typeof registerPendingDeviceToCloud === 'function') {
                registerPendingDeviceToCloud(devId, code);
            }
        }
    });
}

// Food Image Storage Hygiene - Strips raw base64 data URLs > 2048 chars before cloud sync to protect Firestore 1MB document limit
function sanitizeMenuItemForStorage(item) {
    if (!item || typeof item !== 'object') return item;
    const clone = { ...item };
    if (typeof clone.image === 'string' && clone.image.startsWith('data:image/') && clone.image.length > 2048) {
        console.warn(`[Menu Storage Hygiene] Stripping inline base64 image (${clone.image.length} chars) for dish "${clone.name || clone.id}" before cloud sync to protect 1MB Firestore limit.`);
        const fallbackUrl = (typeof getCuratedFoodPhoto === 'function' ? getCuratedFoodPhoto(clone.name || '', clone.category || '') : '') ||
            'https://images.unsplash.com/photo-1546069901-ba9599a7e63c?w=500&auto=format&fit=crop';
        clone.image = fallbackUrl;
    }
    if (clone.imageMetadata && typeof clone.imageMetadata === 'object') {
        const metaUrl = clone.imageMetadata.url;
        if (typeof metaUrl === 'string' && metaUrl.startsWith('data:image/') && metaUrl.length > 2048) {
            clone.imageMetadata = {
                ...clone.imageMetadata,
                url: (typeof clone.image === 'string' && !clone.image.startsWith('data:image/')) ? clone.image : ''
            };
        }
    }
    return clone;
}

/**
 * Resize & compress shop logo to <= 154x154 px and strictly under 35 KB (35,840 bytes)
 * Uses canvas downscaling and progressive JPEG quality reduction.
 * @param {string|File|Blob|HTMLImageElement} source
 * @param {number} [maxDim=154]
 * @param {number} [maxBytes=35840]
 * @returns {Promise<string>}
 */
function resizeAndCompressLogo(source, maxDim = 154, maxBytes = 35840) {
    if (!source) return Promise.resolve('');
    return new Promise((resolve) => {
        // Node / test environment fallback
        if (typeof document === 'undefined' || typeof Image === 'undefined') {
            if (typeof source === 'string') {
                return resolve(source.length > maxBytes ? source.slice(0, maxBytes) : source);
            }
            return resolve('');
        }

        const img = new Image();
        img.crossOrigin = 'anonymous';
        img.onload = () => {
            try {
                let w = img.naturalWidth || img.width || 128;
                let h = img.naturalHeight || img.height || 128;
                if (w > h && w > maxDim) {
                    h = Math.round(h * (maxDim / w));
                    w = maxDim;
                } else if (h > maxDim) {
                    w = Math.round(w * (maxDim / h));
                    h = maxDim;
                }
                w = Math.max(1, Math.min(w, maxDim));
                h = Math.max(1, Math.min(h, maxDim));

                const canvas = document.createElement('canvas');
                canvas.width = w;
                canvas.height = h;
                const ctx = canvas.getContext('2d');
                if (!ctx) {
                    return resolve(typeof source === 'string' ? source : '');
                }
                ctx.fillStyle = '#FFFFFF';
                ctx.fillRect(0, 0, w, h);
                ctx.drawImage(img, 0, 0, w, h);

                let quality = 0.82;
                let dataUrl = canvas.toDataURL('image/jpeg', quality);
                while (dataUrl.length * 0.75 > maxBytes && quality > 0.25) {
                    quality -= 0.12;
                    dataUrl = canvas.toDataURL('image/jpeg', quality);
                }
                resolve(dataUrl);
            } catch (err) {
                console.warn('[LOGO] Compression warning:', err);
                resolve(typeof source === 'string' ? source : '');
            }
        };
        img.onerror = () => {
            resolve(typeof source === 'string' ? source : '');
        };

        if (typeof source === 'string') {
            img.src = source;
        } else if (typeof Blob !== 'undefined' && source instanceof Blob) {
            const reader = new FileReader();
            reader.onload = (e) => { img.src = e.target.result; };
            reader.onerror = () => { resolve(''); };
            reader.readAsDataURL(source);
        } else if (source && source.src) {
            img.src = source.src;
        } else {
            resolve('');
        }
    });
}
if (typeof window !== 'undefined') {
    window.resizeAndCompressLogo = resizeAndCompressLogo;
}
if (typeof window !== 'undefined') {
    window.sanitizeMenuItemForStorage = sanitizeMenuItemForStorage;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports.sanitizeMenuItemForStorage = sanitizeMenuItemForStorage;
    module.exports.getActiveStoreIdentifier = getActiveStoreIdentifier;
    module.exports.getStoreCollectionName = getStoreCollectionName;
    module.exports.getStoreDocRef = getStoreDocRef;
    module.exports.getStoreSubcollectionRef = getStoreSubcollectionRef;
    module.exports.getStoreSubdocRef = getStoreSubdocRef;
    module.exports.subscribeDevicesCloudListener = subscribeDevicesCloudListener;
    module.exports.subscribeSessionsCloudListener = subscribeSessionsCloudListener;
    module.exports.subscribeStaffCloudListener = subscribeStaffCloudListener;
    module.exports.syncDeviceRecordToCloud = syncDeviceRecordToCloud;
    module.exports.syncSessionRecordToCloud = syncSessionRecordToCloud;
    module.exports.syncStaffRecordToCloud = syncStaffRecordToCloud;
    module.exports.dispatchBackendDeviceSync = dispatchBackendDeviceSync;
    module.exports.dispatchBackendSessionSync = dispatchBackendSessionSync;
    module.exports.dispatchBackendStoreSync = dispatchBackendStoreSync;
    module.exports.pruneClientTransactionalCache = pruneClientTransactionalCache;
    module.exports.subscribeInvoicesCloudListener = subscribeInvoicesCloudListener;
    module.exports.resizeAndCompressLogo = resizeAndCompressLogo;
    module.exports.canManageTableStatus = canManageTableStatus;
    module.exports.broadcastTableDelta = broadcastTableDelta;
    module.exports.updateTableStatus = updateTableStatus;
}

let backendSyncTimers = {};
let pendingBackendSyncByStore = {};
let inFlightBackendSyncByStore = {};
let pendingImmediateDrainByStore = {};
let pendingOfflineFlushByStore = {};
let followUpBackendSyncByStore = {};
let _backendSyncSessionEpoch = 0;
let _offlineQueueWriteSeq = 0;

function _normalizeSyncStoreKey(sc) {
    return String(sc || '').trim().toUpperCase();
}

function _isSafeSyncKey(k) {
    return typeof k === 'string' &&
        k.trim() !== '' &&
        k !== '__proto__' &&
        k !== 'constructor' &&
        k !== 'prototype' &&
        !Object.prototype.hasOwnProperty.call(Object.prototype, k);
}

function _sanitizeSyncQueueMap(rawMap) {
    if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return {};
    // Normalize legacy flat single-object queue ({ storeCode: 'STORE-A', menu: [...] })
    if (typeof rawMap.storeCode === 'string' && _isSafeSyncKey(rawMap.storeCode)) {
        const scKey = rawMap.storeCode.trim();
        if (_isSafeSyncKey(scKey)) {
            return { [scKey]: { ...rawMap, storeCode: scKey } };
        }
    }
    const clean = {};
    for (const [k, v] of Object.entries(rawMap)) {
        if (!_isSafeSyncKey(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
        clean[k] = { ...v };
    }
    return clean;
}

function resetBackendSyncQueues() {
    _backendSyncSessionEpoch++;
    _offlineQueueWriteSeq++;
    Object.keys(backendSyncTimers || {}).forEach(k => {
        try { clearTimeout(backendSyncTimers[k]); } catch (e) {}
        delete backendSyncTimers[k];
    });
    pendingBackendSyncByStore = {};
    inFlightBackendSyncByStore = {};
    pendingImmediateDrainByStore = {};
    pendingOfflineFlushByStore = {};
    followUpBackendSyncByStore = {};
    if (typeof window !== 'undefined') {
        window._syncQueueGenByStore = {};
        window._cloudQuotaFallbackActive = false;
    }
}
if (typeof window !== 'undefined') {
    window.resetBackendSyncQueues = resetBackendSyncQueues;
}

let _inMemoryOfflineQueueMap = null;
let _inMemoryUnsyncedOrders = null;

function resetOfflineQueueMemoryCaches() {
    _offlineQueueWriteSeq++;
    _inMemoryOfflineQueueMap = null;
    _inMemoryUnsyncedOrders = null;
}
window.resetOfflineQueueMemoryCaches = resetOfflineQueueMemoryCaches;

function _buildLocalMenuItemMap(items) {
    const map = new Map();
    if (!Array.isArray(items)) return map;
    items.forEach(lm => {
        if (lm && !lm.isDeleted && lm.isAvailable !== false) {
            if (lm.id !== undefined) map.set('id:' + String(lm.id), lm);
            if (lm.name) map.set('name:' + String(lm.name).trim().toLowerCase(), lm);
        }
    });
    return map;
}

function _preserveLocalCustomDishImages(remoteItem, localMap) {
    if (!remoteItem || !localMap) return remoteItem;
    const lm = (remoteItem.id !== undefined && localMap.get('id:' + String(remoteItem.id))) ||
               (remoteItem.name && localMap.get('name:' + String(remoteItem.name).trim().toLowerCase()));
    if (!lm) return remoteItem;
    const isLargeDataImg = (v) => typeof v === 'string' && v.startsWith('data:image/') && v.length > 2048;
    const localImg = isLargeDataImg(lm.image) ? lm.image : '';
    const remoteHasImg = isLargeDataImg(remoteItem.image);
    const localMetaUrl = (lm.imageMetadata && isLargeDataImg(lm.imageMetadata.url)) ? lm.imageMetadata.url : '';
    const remoteHasMetaUrl = Boolean(remoteItem.imageMetadata && isLargeDataImg(remoteItem.imageMetadata.url));
    if ((localImg && !remoteHasImg) || (localMetaUrl && !remoteHasMetaUrl)) {
        const next = { ...remoteItem };
        if (localImg && !remoteHasImg) next.image = localImg;
        if (localMetaUrl && !remoteHasMetaUrl) {
            next.imageMetadata = { ...(next.imageMetadata || {}), url: localMetaUrl };
        }
        return next;
    }
    return remoteItem;
}

function readOfflineSyncQueueMap() {
    if (_inMemoryOfflineQueueMap !== null) {
        return _sanitizeSyncQueueMap(_inMemoryOfflineQueueMap);
    }
    try {
        const raw = localStorage.getItem('billnaw_offline_sync_queue');
        if (!raw) return {};
        const parsed = JSON.parse(raw);
        return _sanitizeSyncQueueMap(parsed);
    } catch (e) {
        return {};
    }
}

async function _readOfflineSyncQueueMapWithIdbFallback() {
    const epochAtStart = _backendSyncSessionEpoch;
    const localMap = readOfflineSyncQueueMap();
    if (localMap && Object.keys(localMap).length > 0) return localMap;
    if (typeof idb !== 'undefined' && idb && typeof idb.get === 'function') {
        let idbTimer = null;
        try {
            const idbQueue = await Promise.race([
                idb.get('billnaw_offline_sync_queue_backup'),
                new Promise((resolve) => { idbTimer = setTimeout(() => resolve(null), 1500); })
            ]);
            if (epochAtStart !== _backendSyncSessionEpoch) {
                return {};
            }
            const sanitizedIdbQueue = _sanitizeSyncQueueMap(idbQueue);
            if (Object.keys(sanitizedIdbQueue).length > 0) {
                // Only cache into _inMemoryOfflineQueueMap if localStorage/memory stayed empty during await;
                // never clobber a concurrent synchronous write (e.g. persistCheckoutPacket()) mid-await.
                const liveAfterIdb = readOfflineSyncQueueMap();
                if (!liveAfterIdb || Object.keys(liveAfterIdb).length === 0) {
                    _inMemoryOfflineQueueMap = _sanitizeSyncQueueMap(sanitizedIdbQueue);
                }
                return _sanitizeSyncQueueMap(sanitizedIdbQueue);
            }
        } catch (_) {
        } finally {
            if (idbTimer) clearTimeout(idbTimer);
        }
    }
    return {};
}

function writeOfflineSyncQueueMap(map) {
    try {
        const cleanMap = _sanitizeSyncQueueMap(map);
        if (Object.keys(cleanMap).length === 0) {
            _inMemoryOfflineQueueMap = null;
            _offlineQueueWriteSeq++;
            localStorage.removeItem('billnaw_offline_sync_queue');
            if (typeof idb !== 'undefined' && idb && typeof idb.set === 'function') {
                try { idb.set('billnaw_offline_sync_queue_backup', {}); } catch (_) {}
            }
        } else {
            const serialized = JSON.stringify(cleanMap);
            let storedInLs = false;
            try {
                localStorage.setItem('billnaw_offline_sync_queue', serialized);
                storedInLs = true;
            } catch (quotaErr) {
                // Evict non-critical logo cache and retry so offline bills/tables are never silently lost
                try { localStorage.removeItem('billnaw_shop_logo'); } catch (_) {}
                try {
                    localStorage.setItem('billnaw_offline_sync_queue', serialized);
                    storedInLs = true;
                } catch (retryErr) {
                    // Remove stale older queue in localStorage so it can never mask newer memory/IDB state
                    try { localStorage.removeItem('billnaw_offline_sync_queue'); } catch (_) {}
                    console.error('[OFFLINE QUEUE] localStorage quota exceeded; mirroring to IndexedDB:', retryErr?.message || retryErr);
                    if (typeof showToast === 'function') {
                        showToast('⚠️ Device storage almost full — offline queue backed up to IndexedDB.', 'warning');
                    }
                }
            }
            _inMemoryOfflineQueueMap = storedInLs ? null : cleanMap;
            _offlineQueueWriteSeq++;
            if (typeof idb !== 'undefined' && idb && typeof idb.set === 'function') {
                try { idb.set('billnaw_offline_sync_queue_backup', cleanMap); } catch (_) {}
            }
        }
    } catch (e) {}
}

function _decodeJwtPayloadUnsafe(rawTok) {
    if (!rawTok || typeof rawTok !== 'string') return null;
    try {
        const parts = rawTok.trim().split('.');
        if (parts.length !== 3) return null;
        const b64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
        const padded = b64 + '='.repeat((4 - (b64.length % 4)) % 4);
        return JSON.parse(atob(padded));
    } catch (_) {
        return null;
    }
}
if (typeof window !== 'undefined') window._decodeJwtPayloadUnsafe = _decodeJwtPayloadUnsafe;

function _normalizeClientSyncRole(roleStr) {
    const r = String(roleStr || '').trim().toLowerCase();
    if (!r) return '';
    if (r === 'superadmin' || r === 'super_admin') return 'superadmin';
    if (r === 'owner' || r === 'admin' || r === 'administrator') return 'owner';
    if (r === 'manager' || r === 'store manager') return 'manager';
    if (r === 'cashier' || r === 'billing') return 'cashier';
    if (r === 'floor server' || r === 'server' || r === 'waiter' || r === 'waiters' || r === 'floor_server') return 'floor server';
    if (r === 'kitchen chef' || r === 'chef' || r === 'kitchen' || r === 'kds') return 'kitchen chef';
    return r;
}

function _clientSyncRoleRank(normRole) {
    switch (normRole) {
        case 'superadmin': return 60;
        case 'owner': return 50;
        case 'manager': return 40;
        case 'cashier': return 30;
        case 'floor server': return 20;
        case 'kitchen chef': return 10;
        default: return 0;
    }
}

function _resolveEffectiveSyncRole(localRoleStr) {
    let eff = _normalizeClientSyncRole(localRoleStr);
    const staffTok = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_staff_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_staff_token'))
        || '';
    const staffClaims = _decodeJwtPayloadUnsafe(staffTok);
    if (staffClaims && staffClaims.role) {
        const signedStaffRole = _normalizeClientSyncRole(staffClaims.role);
        if (signedStaffRole && (!eff || _clientSyncRoleRank(signedStaffRole) < _clientSyncRoleRank(eff))) {
            eff = signedStaffRole;
        }
    }
    const shopTok = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token'))
        || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
        || '';
    const shopClaims = _decodeJwtPayloadUnsafe(shopTok);
    if (shopClaims) {
        const signedShopRole = _normalizeClientSyncRole(shopClaims.role || 'cashier');
        if (signedShopRole && (!eff || _clientSyncRoleRank(signedShopRole) < _clientSyncRoleRank(eff))) {
            eff = signedShopRole;
        }
    }
    return eff;
}

function stripRestrictedSyncPayloadKeys(payload = {}) {
    if (!payload || typeof payload !== 'object') return {};
    const next = { ...payload };
    const RESTRICTED_SYNC_KEYS = [
        'staff', 'replaceStaff', 'deletedStaffId', 'deletedStaffIds',
        'profile', 'ownerEmail',
        'menu', 'categories', 'menuVersion', 'deletedMenuIds', 'deletedMenuNames',
        'stockModifiedIds', 'replaceMenu',
        'expenses', 'dailyReport'
    ];
    RESTRICTED_SYNC_KEYS.forEach(k => delete next[k]);
    return next;
}
if (typeof window !== 'undefined') window.stripRestrictedSyncPayloadKeys = stripRestrictedSyncPayloadKeys;

async function dispatchBackendStoreSync(partialPayload = {}, immediate = false, options = {}) {
    if (!partialPayload || typeof partialPayload !== 'object') return false;
    const isFromOfflineQueue = Boolean(options && options.fromQueue === true);
    const activeStoreCode = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                      localStorage.getItem('billnaw_store_code') ||
                      localStorage.getItem('billnaw_shop_code') ||
                      (shopProfile && (shopProfile.storeCode || shopProfile.id)) ||
                      null;

    if (!activeStoreCode || !_isSafeSyncKey(activeStoreCode)) {
        console.warn('[BACKEND SYNC] No valid active storeCode found. Deferring sync to prevent cross-tenant contamination.');
        return false;
    }

    if (partialPayload.storeCode && _normalizeSyncStoreKey(partialPayload.storeCode) !== _normalizeSyncStoreKey(activeStoreCode)) {
        console.warn(`[BACKEND SYNC] Store mismatch rejected (${partialPayload.storeCode} !== ${activeStoreCode}). Preventing cross-tenant overwrite.`);
        return false;
    }

    const sanitizedPartial = { ...partialPayload };
    if (Array.isArray(sanitizedPartial.staff)) {
        sanitizedPartial.staff = sanitizedPartial.staff.map(sanitizeStaffRecordForCloud);
    }

    const _mergePendingPayloads = (baseObj, incomingObj, targetCode) => {
        const prev = (baseObj && typeof baseObj === 'object') ? baseObj : {};
        const next = (incomingObj && typeof incomingObj === 'object') ? incomingObj : {};
        const merged = { ...prev, ...next, storeCode: targetCode };
        // Deep-merge & sanitize partial table, stock, & history deltas using session-aware LWW so coalescing
        // NEVER overwrites a checkout clear with pre-checkout items, drops queued bills, or passes unsafe keys.
        if ((prev.tables && typeof prev.tables === 'object') || (next.tables && typeof next.tables === 'object')) {
            const safeTables = {};
            if (prev.tables && typeof prev.tables === 'object') {
                for (const [k, v] of Object.entries(prev.tables)) { if (_isSafeClientTableId(k)) safeTables[k] = v; }
            }
            if (next.tables && typeof next.tables === 'object') {
                for (const [k, v] of Object.entries(next.tables)) {
                    if (!_isSafeClientTableId(k)) continue;
                    safeTables[k] = (safeTables[k] !== undefined)
                        ? _mergePendingTableEntry(safeTables[k], v)
                        : v;
                }
            }
            merged.tables = safeTables;
        }
        if ((prev.stockUpdates && typeof prev.stockUpdates === 'object') || (next.stockUpdates && typeof next.stockUpdates === 'object')) {
            const safeUpdates = {};
            if (prev.stockUpdates && typeof prev.stockUpdates === 'object') {
                for (const [k, v] of Object.entries(prev.stockUpdates)) { if (_isSafeSyncKey(k)) safeUpdates[k] = v; }
            }
            if (next.stockUpdates && typeof next.stockUpdates === 'object') {
                for (const [k, v] of Object.entries(next.stockUpdates)) { if (_isSafeSyncKey(k)) safeUpdates[k] = v; }
            }
            merged.stockUpdates = safeUpdates;
        }
        if (prev.stockDeltas && typeof prev.stockDeltas === 'object' && next.stockDeltas && typeof next.stockDeltas === 'object') {
            const combinedDeltas = {};
            for (const [k, v] of Object.entries(prev.stockDeltas)) {
                if (_isSafeSyncKey(k)) combinedDeltas[k] = v;
            }
            for (const [itemId, rawD] of Object.entries(next.stockDeltas)) {
                if (!_isSafeSyncKey(itemId)) continue;
                const prevD = combinedDeltas[itemId];
                if (prevD === undefined) {
                    combinedDeltas[itemId] = rawD;
                } else {
                    const prevVal = (prevD && typeof prevD === 'object') ? Number(prevD.delta || 0) : Number(prevD || 0);
                    const nextVal = (rawD && typeof rawD === 'object') ? Number(rawD.delta || 0) : Number(rawD || 0);
                    const fallbackQty = (rawD && typeof rawD === 'object' && rawD.fallbackQty !== undefined)
                        ? rawD.fallbackQty
                        : (prevD && typeof prevD === 'object' ? prevD.fallbackQty : undefined);
                    combinedDeltas[itemId] = (fallbackQty !== undefined)
                        ? { delta: prevVal + nextVal, fallbackQty }
                        : (prevVal + nextVal);
                }
            }
            merged.stockDeltas = combinedDeltas;
        }
        if (Array.isArray(prev.history) && Array.isArray(next.history)) {
            const histByKey = new Map();
            prev.history.forEach(h => { if (h) histByKey.set(String(h.id || h.billNo || Math.random()), h); });
            next.history.forEach(h => { if (h) histByKey.set(String(h.id || h.billNo || Math.random()), h); });
            merged.history = Array.from(histByKey.values());
        }
        if (Array.isArray(prev.expenses) && Array.isArray(next.expenses)) {
            const expByKey = new Map();
            prev.expenses.forEach(e => { if (e) expByKey.set(String(e.id || Math.random()), e); });
            next.expenses.forEach(e => { if (e) expByKey.set(String(e.id || Math.random()), e); });
            merged.expenses = Array.from(expByKey.values());
        }
        return merged;
    };

    const _subtractCommittedFromQueue = (queuedBucket, committedPayload) => {
        if (!queuedBucket || typeof queuedBucket !== 'object') return {};
        const nextQ = { ...queuedBucket };
        if (nextQ.tables && committedPayload.tables && typeof nextQ.tables === 'object') {
            const remainingTables = {};
            for (const [tId, qTbl] of Object.entries(nextQ.tables)) {
                if (!_isSafeSyncKey(tId)) continue;
                const cTbl = committedPayload.tables[tId];
                if (!cTbl) {
                    remainingTables[tId] = qTbl;
                    continue;
                }
                const qTs = Math.max(_parseClientTableTs(qTbl?.updatedAt), _parseClientTableTs(qTbl?.clearedAt), _parseClientTableTs(qTbl?.savedTime));
                const cTs = Math.max(_parseClientTableTs(cTbl?.updatedAt), _parseClientTableTs(cTbl?.clearedAt), _parseClientTableTs(cTbl?.savedTime));
                const qIsClear = _isClientTableReset(qTbl);
                const cIsClear = _isClientTableReset(cTbl);
                const qHasSameOrNewerClear = Boolean(qIsClear && !cIsClear && qTs >= cTs);
                const qDistinctClearMeta = Boolean(
                    qIsClear &&
                    ((qTbl?.clearedSessionId && qTbl.clearedSessionId !== cTbl?.clearedSessionId) ||
                      (qTbl?.lastOrderId && qTbl.lastOrderId !== cTbl?.lastOrderId))
                );
                const qDistinctActiveSession = Boolean(
                    !qIsClear &&
                    qTbl?.tableSessionId &&
                    qTbl.tableSessionId !== cTbl?.tableSessionId
                );
                if (qTs > cTs || qHasSameOrNewerClear || qDistinctClearMeta || qDistinctActiveSession) {
                    remainingTables[tId] = qTbl;
                }
            }
            if (Object.keys(remainingTables).length > 0) nextQ.tables = remainingTables;
            else delete nextQ.tables;
        }
        if (Array.isArray(nextQ.history) && Array.isArray(committedPayload.history)) {
            const committedIds = new Set(committedPayload.history.map(h => h && String(h.id || h.billNo || '')).filter(Boolean));
            const committedRefs = new Set(committedPayload.history);
            const remHist = nextQ.history.filter(h => h && !committedRefs.has(h) && !((h.id || h.billNo) && committedIds.has(String(h.id || h.billNo || ''))));
            if (remHist.length > 0) nextQ.history = remHist;
            else delete nextQ.history;
        }
        if (nextQ.stockDeltas && committedPayload.stockDeltas && typeof nextQ.stockDeltas === 'object') {
            const remDeltas = {};
            for (const [idKey, qD] of Object.entries(nextQ.stockDeltas)) {
                if (!_isSafeSyncKey(idKey)) continue;
                const qVal = (qD && typeof qD === 'object') ? Number(qD.delta || 0) : Number(qD || 0);
                const cD = committedPayload.stockDeltas[idKey];
                const cVal = (cD && typeof cD === 'object') ? Number(cD.delta || 0) : Number(cD || 0);
                const diff = qVal - cVal;
                if (diff !== 0) {
                    remDeltas[idKey] = (qD && typeof qD === 'object') ? { ...qD, delta: diff } : diff;
                }
            }
            if (Object.keys(remDeltas).length > 0) nextQ.stockDeltas = remDeltas;
            else delete nextQ.stockDeltas;
        }
        return nextQ;
    };

    const normActiveStoreKey = _normalizeSyncStoreKey(activeStoreCode);
    const storeBucket = isFromOfflineQueue
        ? { ...(pendingBackendSyncByStore[normActiveStoreKey] || {}), storeCode: activeStoreCode }
        : _mergePendingPayloads(pendingBackendSyncByStore[normActiveStoreKey], sanitizedPartial, activeStoreCode);
    const activeOwnerEmail = (typeof shopProfile !== 'undefined' && (shopProfile?.ownerEmail || shopProfile?.email)) ||
                             localStorage.getItem('billnaw_auth_email') ||
                             localStorage.getItem('billnaw_owner_email') ||
                             localStorage.getItem('billnaw_shop_email') || '';
    if (activeOwnerEmail && !storeBucket.ownerEmail) {
        storeBucket.ownerEmail = activeOwnerEmail.trim().toLowerCase();
    }
    if (!isFromOfflineQueue) {
        pendingBackendSyncByStore[normActiveStoreKey] = storeBucket;
        if (typeof window !== 'undefined') {
            window._syncQueueGenByStore = window._syncQueueGenByStore || {};
            window._syncQueueGenByStore[normActiveStoreKey] = (window._syncQueueGenByStore[normActiveStoreKey] || 0) + 1;
        }
    }

    const _executeSingleSync = async (targetStoreCode = activeStoreCode, useOfflineSnapshot = false) => {
        if (!_isSafeSyncKey(targetStoreCode)) return false;
        const mySyncEpoch = _backendSyncSessionEpoch;
        const normTargetKey = _normalizeSyncStoreKey(targetStoreCode);
        if (!normTargetKey) return false;
        if (typeof window !== 'undefined') window._lastBackendSyncStatus = 0;
        let payloadToSend = useOfflineSnapshot ? {} : { ...(pendingBackendSyncByStore[normTargetKey] || {}) };
        if (!useOfflineSnapshot) delete pendingBackendSyncByStore[normTargetKey];
        if (backendSyncTimers[normTargetKey]) {
            clearTimeout(backendSyncTimers[normTargetKey]);
            delete backendSyncTimers[normTargetKey];
        }

        const _resolveCurrentActiveStoreCode = () => (
            (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
            (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code')) : null) ||
            (typeof shopProfile !== 'undefined' && shopProfile ? (shopProfile.storeCode || shopProfile.id) : null) ||
            null
        );
        const _isSyncContextValid = (expectedEpoch) => {
            if (expectedEpoch !== _backendSyncSessionEpoch) return false;
            const curCode = _resolveCurrentActiveStoreCode();
            return Boolean(curCode && _normalizeSyncStoreKey(curCode) === normTargetKey);
        };

        if (mySyncEpoch !== _backendSyncSessionEpoch) {
            return false;
        }

        const _resolvePostAwaitQueueMap = (qMapIdbOrLocal, preSeq, preRaw, preMap, postSeq, postRaw, postMap) => {
            if (preSeq === postSeq && preRaw === postRaw) {
                return _sanitizeSyncQueueMap(qMapIdbOrLocal);
            }
            const preStoreNorms = new Set();
            if (preMap && typeof preMap === 'object') {
                for (const [k, v] of Object.entries(preMap)) {
                    if (!_isSafeSyncKey(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
                    preStoreNorms.add(_normalizeSyncStoreKey(v.storeCode || k));
                }
            }
            const out = _sanitizeSyncQueueMap(postMap);
            if (qMapIdbOrLocal && typeof qMapIdbOrLocal === 'object' && !Array.isArray(qMapIdbOrLocal)) {
                for (const [k, v] of Object.entries(qMapIdbOrLocal)) {
                    if (!_isSafeSyncKey(k) || !v || typeof v !== 'object' || Array.isArray(v)) continue;
                    const kNorm = _normalizeSyncStoreKey(v.storeCode || k);
                    // Only restore from IDB fallback if queue lacked this store prior to await;
                    // otherwise postMap already reflects authoritative disk/memory state + any during-await delta/drain.
                    if (!kNorm || preStoreNorms.has(kNorm)) continue;
                    const postMatchKey = Object.keys(out).find(ek => _normalizeSyncStoreKey(out[ek]?.storeCode || ek) === kNorm);
                    if (postMatchKey) {
                        const bucketStoreCode = out[postMatchKey]?.storeCode || v.storeCode || postMatchKey || k;
                        out[postMatchKey] = _mergePendingPayloads(v, out[postMatchKey], bucketStoreCode);
                    } else {
                        out[k] = { ...v };
                    }
                }
            }
            return out;
        };

        // Verify store is still active before dispatching over the network
        const currentActiveCode = _resolveCurrentActiveStoreCode();
        if (!currentActiveCode || _normalizeSyncStoreKey(currentActiveCode) !== normTargetKey) {
            if (mySyncEpoch === _backendSyncSessionEpoch) {
                const preSwSeq = _offlineQueueWriteSeq;
                const preSwRaw = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_offline_sync_queue') || '') : '';
                const preSwMap = readOfflineSyncQueueMap();
                const qMapIdb = await _readOfflineSyncQueueMapWithIdbFallback();
                const postSwSeq = _offlineQueueWriteSeq;
                const postSwRaw = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_offline_sync_queue') || '') : '';
                const qMap = _resolvePostAwaitQueueMap(qMapIdb, preSwSeq, preSwRaw, preSwMap, postSwSeq, postSwRaw, readOfflineSyncQueueMap());
                if (mySyncEpoch === _backendSyncSessionEpoch && Object.keys(payloadToSend).length > 0) {
                    const qKeyOrig = Object.keys(qMap).find(k => _isSafeSyncKey(k) && _normalizeSyncStoreKey(qMap[k]?.storeCode || k) === normTargetKey) || targetStoreCode;
                    if (_isSafeSyncKey(qKeyOrig)) {
                        const prevOrig = Object.hasOwn(qMap, qKeyOrig) ? qMap[qKeyOrig] : null;
                        qMap[qKeyOrig] = _mergePendingPayloads(prevOrig, payloadToSend, targetStoreCode);
                        writeOfflineSyncQueueMap(qMap);
                    }
                }
            }
            console.warn(`[BACKEND SYNC] Active store changed during sync (${targetStoreCode} -> ${currentActiveCode}). Preserving queued payload under original storeCode.`);
            return false;
        }

        const preAwaitSeq = _offlineQueueWriteSeq;
        const preAwaitLsRaw = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_offline_sync_queue') || '') : '';
        const preAwaitLsMap = readOfflineSyncQueueMap();
        const qMapBefore = await _readOfflineSyncQueueMapWithIdbFallback();
        if (!_isSyncContextValid(mySyncEpoch)) {
            return false;
        }
        // Re-read synchronous local/memory queue & absorb any pending delta added during the await microtask
        // without double-summing stockDeltas that were already on disk before await.
        const postAwaitSeq = _offlineQueueWriteSeq;
        const postAwaitLsRaw = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_offline_sync_queue') || '') : '';
        const effectiveQMapBefore = _resolvePostAwaitQueueMap(qMapBefore, preAwaitSeq, preAwaitLsRaw, preAwaitLsMap, postAwaitSeq, postAwaitLsRaw, readOfflineSyncQueueMap());
        if (!useOfflineSnapshot && pendingBackendSyncByStore[normTargetKey] && typeof pendingBackendSyncByStore[normTargetKey] === 'object') {
            const arrivedDuringAwait = pendingBackendSyncByStore[normTargetKey];
            delete pendingBackendSyncByStore[normTargetKey];
            payloadToSend = _mergePendingPayloads(payloadToSend, arrivedDuringAwait, targetStoreCode);
        }
        const dispatchGen = (typeof window !== 'undefined' && window._syncQueueGenByStore)
            ? (window._syncQueueGenByStore[normTargetKey] || 0)
            : 0;
        const existingQueueKey = Object.keys(effectiveQMapBefore).find(k =>
            _isSafeSyncKey(k) && _normalizeSyncStoreKey(effectiveQMapBefore[k]?.storeCode || k) === normTargetKey
        );
        const queuedForStore = (existingQueueKey && Object.hasOwn(effectiveQMapBefore, existingQueueKey)) ? effectiveQMapBefore[existingQueueKey] : null;
        if (useOfflineSnapshot && !queuedForStore) {
            // Queue was already drained and cleared by the immediately preceding in-flight sync;
            // never fall back to a stale closure's sanitizedPartial (prevents double stockDeltas deduction).
            return true;
        }
        const finalPayload = useOfflineSnapshot
            ? { ...queuedForStore, storeCode: targetStoreCode }
            : _mergePendingPayloads(queuedForStore, payloadToSend, targetStoreCode);
        if (!useOfflineSnapshot && Object.keys(payloadToSend).length > 0) {
            const qKeySave = existingQueueKey || targetStoreCode;
            if (_isSafeSyncKey(qKeySave)) {
                effectiveQMapBefore[qKeySave] = { ...finalPayload };
                writeOfflineSyncQueueMap(effectiveQMapBefore);
            }
        }

        // Role-aware payload sanitization: prevent queued Admin-only fields (like staff/profile) from causing 403 or bypassing locked terminals
        let preservedRestrictedFields = null;
        const _persistDeferredQueueSnapshot = () => {
            try {
                if (!_isSyncContextValid(mySyncEpoch)) return;
                const qMapDefer = readOfflineSyncQueueMap();
                const liveDeferKey = Object.keys(qMapDefer).find(k => _isSafeSyncKey(k) && _normalizeSyncStoreKey(qMapDefer[k]?.storeCode || k) === normTargetKey);
                const qKeyDefer = liveDeferKey || existingQueueKey || targetStoreCode;
                if (_isSafeSyncKey(qKeyDefer) && (!Object.hasOwn(qMapDefer, qKeyDefer) || !qMapDefer[qKeyDefer] || typeof qMapDefer[qKeyDefer] !== 'object')) {
                    qMapDefer[qKeyDefer] = { ...finalPayload };
                    writeOfflineSyncQueueMap(qMapDefer);
                }
            } catch (_) {}
        };
        try {
            const isLocked = Boolean(
                (typeof window !== 'undefined' && window.isTerminalLocked) ||
                (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true')
            );
            if (isLocked) {
                _persistDeferredQueueSnapshot();
                return false;
            }
            const pinAuthUntil = Number((typeof window !== 'undefined' && window._menuAdminPinAuthorizedUntil) || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_admin_pin_auth_until')) || 0);
            const isPinElevated = pinAuthUntil > Date.now();
            let activeStaffObj = (typeof window !== 'undefined' && 'currentStaff' in window)
                ? window.currentStaff
                : (typeof currentStaff !== 'undefined' ? currentStaff : null);
            if (!activeStaffObj || !activeStaffObj.role) {
                try {
                    const storedActiveRaw = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_active_staff')) ||
                        (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_active_staff')) || '';
                    if (storedActiveRaw) {
                        const parsedActive = JSON.parse(storedActiveRaw);
                        if (parsedActive && parsedActive.role) {
                            activeStaffObj = parsedActive;
                        }
                    }
                } catch (_) {}
            }
            const hasActiveStaff = Boolean(activeStaffObj && activeStaffObj.role);
            const storedStaffRaw = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_store_staff') : '';
            let hasStoredStaff = false;
            if (storedStaffRaw) {
                try {
                    const parsedStored = JSON.parse(storedStaffRaw);
                    hasStoredStaff = Array.isArray(parsedStored) && parsedStored.length > 0;
                } catch (_) {
                    hasStoredStaff = true;
                }
            }
            const isExplicitMaster = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true');
            const isShopAuthedMode = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
            const hasShopAuthToken = Boolean(
                (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_token')) ||
                (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token'))
            );
            const isOwnerSetupSession = !hasActiveStaff &&
                !hasStoredStaff &&
                isExplicitMaster &&
                isShopAuthedMode &&
                hasShopAuthToken &&
                (typeof staffList === 'undefined' || !Array.isArray(staffList) || staffList.length === 0);
            const isDefaultBootFallback = Boolean(typeof window !== 'undefined' && window._isDefaultBootStaffFallback === true);
            if ((!hasActiveStaff || isDefaultBootFallback) && !isOwnerSetupSession) {
                // Terminal is awaiting Staff PIN selection (or sitting on unverified boot default staffList[0]):
                // defer queue locally instead of firing a 403 burst
                _persistDeferredQueueSnapshot();
                return false;
            }
            const rawLocalRole = hasActiveStaff
                ? String(activeStaffObj.role).trim().toLowerCase()
                : (isOwnerSetupSession ? 'admin' : '');
            const normStaffRole = _resolveEffectiveSyncRole(rawLocalRole);
            const isAdminStaff = normStaffRole === 'admin' || normStaffRole === 'owner' || normStaffRole === 'superadmin';
            const preserveKey = (key) => {
                if (finalPayload[key] !== undefined) {
                    if (!preservedRestrictedFields) preservedRestrictedFields = { storeCode: targetStoreCode };
                    preservedRestrictedFields[key] = finalPayload[key];
                    delete finalPayload[key];
                }
            };
            const hasOperationalFields = finalPayload.tables !== undefined || finalPayload.menu !== undefined || finalPayload.categories !== undefined || finalPayload.history !== undefined || finalPayload.kots !== undefined || finalPayload.customers !== undefined || finalPayload.expenses !== undefined || finalPayload.dailyReport !== undefined || finalPayload.stockUpdates !== undefined || finalPayload.stockDeltas !== undefined || finalPayload.khata !== undefined;
            if (!isAdminStaff && hasOperationalFields) {
                preserveKey('staff');
                preserveKey('replaceStaff');
                preserveKey('deletedStaffId');
                preserveKey('deletedStaffIds');
                preserveKey('profile');
                delete finalPayload.staff;
                delete finalPayload.replaceStaff;
                delete finalPayload.deletedStaffId;
                delete finalPayload.deletedStaffIds;
                delete finalPayload.profile;
            }
            if (!isAdminStaff && !hasOperationalFields && (finalPayload.staff !== undefined || finalPayload.profile !== undefined || finalPayload.replaceStaff !== undefined || finalPayload.deletedStaffId !== undefined || finalPayload.deletedStaffIds !== undefined)) {
                _persistDeferredQueueSnapshot();
                return false;
            }
            const canSyncMenu = isAdminStaff || isPinElevated || normStaffRole === 'manager' || normStaffRole === 'cashier';
            if (!canSyncMenu) {
                preserveKey('menu');
                preserveKey('menuVersion');
                preserveKey('deletedMenuIds');
                preserveKey('deletedMenuNames');
                preserveKey('categories');
                preserveKey('stockModifiedIds');
                preserveKey('replaceMenu');
                delete finalPayload.menu;
                delete finalPayload.menuVersion;
                delete finalPayload.deletedMenuIds;
                delete finalPayload.deletedMenuNames;
                delete finalPayload.categories;
                delete finalPayload.stockModifiedIds;
                delete finalPayload.replaceMenu;
            }
            const canSettleOrReport = isAdminStaff || normStaffRole === 'manager' || normStaffRole === 'cashier';
            if (!canSettleOrReport) {
                preserveKey('history');
                preserveKey('khata');
                preserveKey('dailyReport');
                preserveKey('stockUpdates');
                preserveKey('stockDeltas');
                preserveKey('expenses');
                preserveKey('customers');
            }
            const canManageReportsAndExpenses = isAdminStaff || normStaffRole === 'manager';
            if (!canManageReportsAndExpenses) {
                preserveKey('expenses');
                preserveKey('dailyReport');
            }
            const canTakeOrders = isAdminStaff || normStaffRole === 'manager' || normStaffRole === 'cashier' || normStaffRole === 'floor server' || normStaffRole === 'server' || normStaffRole === 'waiter';
            if (!canTakeOrders) {
                preserveKey('tables');
                // Kitchen Chef only has update_prep_status (kots)
            }
            const hasRemainingPayloads = (
                finalPayload.tables !== undefined ||
                finalPayload.menu !== undefined ||
                finalPayload.categories !== undefined ||
                finalPayload.menuVersion !== undefined ||
                finalPayload.deletedMenuIds !== undefined ||
                finalPayload.deletedMenuNames !== undefined ||
                finalPayload.stockModifiedIds !== undefined ||
                finalPayload.replaceMenu !== undefined ||
                finalPayload.history !== undefined ||
                finalPayload.kots !== undefined ||
                finalPayload.customers !== undefined ||
                finalPayload.expenses !== undefined ||
                finalPayload.dailyReport !== undefined ||
                finalPayload.stockUpdates !== undefined ||
                finalPayload.stockDeltas !== undefined ||
                finalPayload.khata !== undefined ||
                finalPayload.staff !== undefined ||
                finalPayload.replaceStaff !== undefined ||
                finalPayload.deletedStaffId !== undefined ||
                finalPayload.deletedStaffIds !== undefined ||
                finalPayload.profile !== undefined
            );
            if (!hasRemainingPayloads) {
                if (preservedRestrictedFields) {
                    // finalPayload (prior to key preservation) was already queued synchronously on disk/memory;
                    // only restore preservedRestrictedFields if no live bucket exists so stockDeltas never double-sum.
                    const qMapHold = readOfflineSyncQueueMap();
                    const liveHoldKey = Object.keys(qMapHold).find(k => _isSafeSyncKey(k) && _normalizeSyncStoreKey(qMapHold[k]?.storeCode || k) === normTargetKey);
                    const qKeyHold = liveHoldKey || existingQueueKey || targetStoreCode;
                    if (_isSafeSyncKey(qKeyHold) && (!Object.hasOwn(qMapHold, qKeyHold) || !qMapHold[qKeyHold] || typeof qMapHold[qKeyHold] !== 'object')) {
                        qMapHold[qKeyHold] = { ...preservedRestrictedFields, storeCode: targetStoreCode };
                        writeOfflineSyncQueueMap(qMapHold);
                    }
                }
                return false;
            }
        } catch (sanErr) {
            console.warn('[BACKEND SYNC] Sanitization error; deferring sync:', sanErr?.message || sanErr);
            _persistDeferredQueueSnapshot();
            return false;
        }

        let timeoutId = null;
        let signal = undefined;
        if (typeof AbortController !== 'undefined') {
            const controller = new AbortController();
            timeoutId = setTimeout(() => controller.abort(), 10000); // 10s low-network timeout
            signal = controller.signal;
        }

        let activeToken = '';
        try {
            activeToken = (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_auth_token') : '') ||
                          (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_auth_token') : '') || '';
        } catch (_) {}

        delete finalPayload.token;

        const reqHeaders = {
            'Content-Type': 'application/json',
            'x-shop-id': targetStoreCode,
            'x-store-code': targetStoreCode,
            'x-shop-email': finalPayload.ownerEmail || ''
        };
        if (activeToken) {
            reqHeaders['Authorization'] = 'Bearer ' + activeToken;
            reqHeaders['x-auth-token'] = activeToken;
            reqHeaders['x-session-token'] = activeToken;
        }

        const sentHadRestrictedKeys = Boolean(
            finalPayload.staff !== undefined ||
            finalPayload.replaceStaff !== undefined ||
            finalPayload.deletedStaffId !== undefined ||
            finalPayload.deletedStaffIds !== undefined ||
            finalPayload.profile !== undefined ||
            finalPayload.menu !== undefined ||
            finalPayload.categories !== undefined ||
            finalPayload.menuVersion !== undefined ||
            finalPayload.deletedMenuIds !== undefined ||
            finalPayload.deletedMenuNames !== undefined ||
            finalPayload.stockModifiedIds !== undefined ||
            finalPayload.replaceMenu !== undefined ||
            finalPayload.expenses !== undefined ||
            finalPayload.dailyReport !== undefined
        );

        const OFFLINE_HISTORY_BATCH_SIZE = 50;
        const fullPreBatchHistory = Array.isArray(finalPayload.history) ? finalPayload.history : null;
        const hasMoreQueuedBatches = Boolean(fullPreBatchHistory && fullPreBatchHistory.length > OFFLINE_HISTORY_BATCH_SIZE);
        if (hasMoreQueuedBatches) {
            finalPayload.history = fullPreBatchHistory.slice(0, OFFLINE_HISTORY_BATCH_SIZE);
        }

        const _recordSyncDeadLetterEntry = ({ storeCode = targetStoreCode, status = 403, reason = '', error = '', payload = null } = {}) => {
            try {
                if (typeof localStorage !== 'undefined') {
                    let dlq = [];
                    try {
                        const rawDlq = localStorage.getItem('billnaw_sync_dead_letter_queue');
                        const parsedDlq = rawDlq ? JSON.parse(rawDlq) : [];
                        if (Array.isArray(parsedDlq)) dlq = parsedDlq;
                    } catch (_) { dlq = []; }
                    dlq.push({
                        id: `dlq_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
                        timestamp: new Date().toISOString(),
                        storeCode: String(storeCode || ''),
                        status: Number(status || 403),
                        reason: String(reason || ''),
                        error: String(error || 'Sync rejected with HTTP 403'),
                        payload
                    });
                    const boundedDlq = dlq.slice(-200);
                    localStorage.setItem('billnaw_sync_dead_letter_queue', JSON.stringify(boundedDlq));
                }
            } catch (_) {}
            if (payload && Array.isArray(payload.history) && payload.history.length > 0 && typeof _markOrdersSyncedFromLocalLedger === 'function') {
                _markOrdersSyncedFromLocalLedger(payload.history);
            }
            console.warn(`[BACKEND SYNC] Dead-lettered 403-rejected payload for ${storeCode}:`, reason || error || '403');
            try {
                if (typeof showToast === 'function') {
                    showToast('⚠️ Offline sync rejected (403). Affected items moved to dead-letter recovery log.', 'warning');
                }
            } catch (_) {}
        };

        if (typeof window !== 'undefined') {
            window._inFlightBackendSyncCount = (Number(window._inFlightBackendSyncCount) || 0) + 1;
        }
        try {
            const bodyJson = JSON.stringify(finalPayload);
            const fetchOptions = {
                method: 'POST',
                headers: reqHeaders,
                body: bodyJson,
                signal
            };
            const bodyBytes = (typeof TextEncoder !== 'undefined')
                ? new TextEncoder().encode(bodyJson).length
                : (bodyJson.length * 3);
            if (immediate && bodyBytes < 48000) {
                fetchOptions.keepalive = true;
            }
            const res = await fetch('/api/sync/store-data', fetchOptions);
            if (timeoutId) clearTimeout(timeoutId);
            // Cross-tenant safety: if the store switched or tenant local data was purged while this fetch was in-flight,
            // discard response side effects so Store A never mutates Store B's menu, stock, version, or auth tokens.
            if (!_isSyncContextValid(mySyncEpoch)) {
                return false;
            }
            if (typeof window !== 'undefined') window._lastBackendSyncStatus = res ? Number(res.status || 0) : 0;
            if (res && res.ok) {
                const rawContentType = (res.headers && typeof res.headers.get === 'function')
                    ? res.headers.get('content-type')
                    : null;
                const hasContentTypeHeader = typeof rawContentType === 'string' && rawContentType.trim() !== '';
                const isRealFetchResponse = typeof Response !== 'undefined' && res instanceof Response;
                if (isRealFetchResponse || hasContentTypeHeader) {
                    if (!String(rawContentType || '').toLowerCase().includes('application/json')) {
                        const ctErr = new Error(`Unexpected sync response content-type: ${rawContentType || 'missing'}`);
                        ctErr.httpStatus = Number(res.status || 200);
                        throw ctErr;
                    }
                }
                let respJson = null;
                if (typeof res.json === 'function') {
                    try {
                        respJson = await res.json();
                    } catch (jsonErr) {
                        const parseErr = new Error(`Invalid JSON sync response: ${jsonErr?.message || 'parse failed'}`);
                        parseErr.httpStatus = Number(res.status || 200);
                        throw parseErr;
                    }
                }
                if (!_isSyncContextValid(mySyncEpoch)) {
                    return false;
                }
                if (!respJson || typeof respJson !== 'object' || respJson.success !== true) {
                    const rejectErr = new Error((respJson && respJson.error) || 'Sync rejected or unacknowledged by server');
                    rejectErr.httpStatus = Number(res.status || 200);
                    throw rejectErr;
                }
                if (typeof window !== 'undefined') {
                    window._cloudQuotaFallbackActive = Boolean(respJson && respJson.quotaFallback === true);
                }
                if (respJson && respJson.liveMetaVersions && typeof respJson.liveMetaVersions === 'object' && typeof _selfBumpedLiveMetaVersions !== 'undefined') {
                    const ALLOWED_CLIENT_SELF_META_KEYS = new Set(['profileVersion', 'customersVersion', 'khataVersion', 'expensesVersion', 'voidVersion']);
                    const prevSelf = _selfBumpedLiveMetaVersions[normTargetKey] || {};
                    const nextSelf = { ...prevSelf };
                    for (const [mk, mv] of Object.entries(respJson.liveMetaVersions)) {
                        if (!ALLOWED_CLIENT_SELF_META_KEYS.has(mk)) continue;
                        const numMv = Number(mv || 0);
                        if (Number.isFinite(numMv) && numMv > Number(nextSelf[mk] || 0)) {
                            nextSelf[mk] = numMv;
                        }
                    }
                    _selfBumpedLiveMetaVersions[normTargetKey] = nextSelf;
                }
                lastCloudSyncTime = Date.now();
                setCloudSyncStatus('synced', 'Real-Time Synced');
                // Adopt strictly monotonic menuVersion returned by server so all devices converge cleanly
                if (respJson && respJson.stockLevels && typeof respJson.stockLevels === 'object' && typeof _applyRealtimeStockLevelsToLocalMenu === 'function') {
                    _applyRealtimeStockLevelsToLocalMenu(
                        respJson.stockLevels,
                        respJson.stockItemTimestamps || null,
                        Number(respJson.stockUpdatedAt || 0) || Date.now()
                    );
                }
                if (respJson && Number.isFinite(Number(respJson.menuVersion)) && Number(respJson.menuVersion) > 0) {
                    const serverMenuVer = Number(respJson.menuVersion);
                    const currentLocalVer = Number((typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_menu_version') : 0) || (shopProfile && shopProfile.menuVersion) || 0) || 0;
                    if (serverMenuVer > currentLocalVer) {
                        try { localStorage.setItem('billnaw_menu_version', String(serverMenuVer)); } catch (_) {}
                        if (typeof shopProfile !== 'undefined' && shopProfile) shopProfile.menuVersion = serverMenuVer;
                        if (typeof window !== 'undefined') window.currentMenuVersion = serverMenuVer;
                    }
                } else if (respJson && respJson.staleMenuRejected === true) {
                    // Stale offline device menu write was rejected by server. Reset local version so remote snapshot immediately triggers full cloud adoption (CASE 2).
                    console.warn('[BACKEND SYNC] Local menu was rejected as stale by server. Resetting local version to trigger cloud adoption.');
                    try { localStorage.removeItem('billnaw_menu_version'); } catch (_) {}
                    if (typeof shopProfile !== 'undefined' && shopProfile) shopProfile.menuVersion = 0;
                    if (typeof window !== 'undefined') window.currentMenuVersion = 0;
                    if (typeof runBackgroundHealthCheck === 'function') runBackgroundHealthCheck(true, { forceFull: true });
                }
                const latestGen = (typeof window !== 'undefined' && window._syncQueueGenByStore)
                    ? (window._syncQueueGenByStore[normTargetKey] || 0)
                    : dispatchGen;
                const qMapAfter = readOfflineSyncQueueMap();
                const qKeyAfter = Object.keys(qMapAfter).find(k =>
                    _isSafeSyncKey(k) && _normalizeSyncStoreKey(qMapAfter[k]?.storeCode || k) === normTargetKey
                ) || existingQueueKey || targetStoreCode;
                if (latestGen === dispatchGen && !hasMoreQueuedBatches) {
                    Object.keys(qMapAfter).forEach(k => {
                        if (_isSafeSyncKey(k) && Object.hasOwn(qMapAfter, k) && _normalizeSyncStoreKey(qMapAfter[k]?.storeCode || k) === normTargetKey) {
                            delete qMapAfter[k];
                        }
                    });
                    if (preservedRestrictedFields && _isSafeSyncKey(qKeyAfter)) {
                        qMapAfter[qKeyAfter] = { ...preservedRestrictedFields, storeCode: targetStoreCode };
                    }
                    writeOfflineSyncQueueMap(qMapAfter);
                } else {
                    const liveAfterBucket = (_isSafeSyncKey(qKeyAfter) && Object.hasOwn(qMapAfter, qKeyAfter))
                        ? qMapAfter[qKeyAfter]
                        : (hasMoreQueuedBatches ? { ...finalPayload, history: fullPreBatchHistory } : null);
                    const remainder = _subtractCommittedFromQueue(liveAfterBucket, finalPayload);
                    const hasRem = Object.keys(remainder).some(k => k !== 'storeCode' && k !== 'ownerEmail');
                    if ((hasRem || preservedRestrictedFields) && _isSafeSyncKey(qKeyAfter)) {
                        qMapAfter[qKeyAfter] = preservedRestrictedFields
                            ? { ...preservedRestrictedFields, ...remainder, storeCode: targetStoreCode }
                            : remainder;
                    } else if (_isSafeSyncKey(qKeyAfter) && Object.hasOwn(qMapAfter, qKeyAfter)) {
                        delete qMapAfter[qKeyAfter];
                    }
                    writeOfflineSyncQueueMap(qMapAfter);
                }
                return true;
            } else if (res && (res.status === 401 || res.status === 403)) {
                console.warn(`[BACKEND SYNC] RBAC/Auth rejected (${res.status}) - handling queue safely`);
                if (res.status === 401) {
                    const isStaffTokenRejected = res.headers && res.headers.get('x-staff-token-invalid') === '1';
                    const qMapErr = readOfflineSyncQueueMap();
                    const liveErrKey401 = Object.keys(qMapErr).find(k => _isSafeSyncKey(k) && _normalizeSyncStoreKey(qMapErr[k]?.storeCode || k) === normTargetKey);
                    const qKey = liveErrKey401 || existingQueueKey || targetStoreCode;
                    if (_isSafeSyncKey(qKey)) {
                        // finalPayload was already queued on disk before fetch; keep newer concurrent disk writes intact
                        let baseErrBucket = (Object.hasOwn(qMapErr, qKey) && qMapErr[qKey] && typeof qMapErr[qKey] === 'object') ? { ...qMapErr[qKey] } : { ...finalPayload };
                        if (preservedRestrictedFields) {
                            baseErrBucket = { ...preservedRestrictedFields, ...baseErrBucket, storeCode: targetStoreCode };
                        }
                        qMapErr[qKey] = baseErrBucket;
                        writeOfflineSyncQueueMap(qMapErr);
                    }
                    const isDemoSync = (typeof window !== 'undefined' && window.IS_DEMO_MODE === true) ||
                        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'demo');
                    if (isStaffTokenRejected) {
                        // Staff PIN session expired/invalid: keep shop signed in, lock PIN pad only
                        setCloudSyncStatus('offline', 'Staff PIN Required (Saved Locally)');
                        if (typeof window !== 'undefined') window._menuAdminPinAuthorizedUntil = 0;
                        if (typeof clearSignedStaffTokens === 'function') {
                            clearSignedStaffTokens('all');
                        } else {
                            try {
                                localStorage.removeItem('billnaw_staff_token');
                                sessionStorage.removeItem('billnaw_staff_token');
                                sessionStorage.removeItem('billnaw_elevated_staff_token');
                            } catch (e) {}
                        }
                        try { sessionStorage.removeItem('billnaw_admin_pin_auth_until'); } catch (e) {}
                        const lastLockAt = (typeof window !== 'undefined' && window._lastStaffLockAt) ? Number(window._lastStaffLockAt) : 0;
                        if (!isDemoSync && (Date.now() - lastLockAt) >= 2000 && typeof lockTerminal === 'function') {
                            if (typeof window !== 'undefined') window._lastStaffLockAt = Date.now();
                            lockTerminal(true);
                        }
                    } else if (!isDemoSync) {
                        setCloudSyncStatus('offline', 'Auth Required (Saved Locally)');
                        if (typeof window !== 'undefined') window._menuAdminPinAuthorizedUntil = 0;
                        if (typeof clearSignedStaffTokens === 'function') clearSignedStaffTokens('all');
                        try {
                            localStorage.removeItem('billnaw_auth_token');
                            localStorage.removeItem('billnaw_auth_mode');
                            localStorage.removeItem('billnaw_staff_token');
                            sessionStorage.removeItem('billnaw_auth_token');
                            sessionStorage.removeItem('billnaw_staff_token');
                            sessionStorage.removeItem('billnaw_elevated_staff_token');
                            sessionStorage.removeItem('billnaw_admin_pin_auth_until');
                        } catch (e) {}
                        const lastPromptAt = (typeof window !== 'undefined' && window._lastShopAuthPromptAt) ? Number(window._lastShopAuthPromptAt) : 0;
                        if ((Date.now() - lastPromptAt) >= 3000 && typeof openShopAuthModal === 'function') {
                            if (typeof window !== 'undefined') window._lastShopAuthPromptAt = Date.now();
                            openShopAuthModal(true);
                        }
                    }
                } else {
                    // 403 Forbidden: inspect backend reason so unrecoverable tenant mismatches or already-stripped
                    // operational rejections never get trapped in an infinite offline queue retry loop.
                    let errBody = null;
                    if (typeof res.json === 'function') {
                        try { errBody = await res.json(); } catch (_) {}
                    }
                    if (!_isSyncContextValid(mySyncEpoch)) {
                        return false;
                    }
                    const rejectReason = String(errBody?.reason || '').trim().toUpperCase();
                    const qMapErr = readOfflineSyncQueueMap();
                    const liveErrKey403 = Object.keys(qMapErr).find(k => _isSafeSyncKey(k) && _normalizeSyncStoreKey(qMapErr[k]?.storeCode || k) === normTargetKey);
                    const qKey = liveErrKey403 || existingQueueKey || targetStoreCode;
                    const existingBucket = (_isSafeSyncKey(qKey) && Object.hasOwn(qMapErr, qKey)) ? qMapErr[qKey] : null;
                    Object.keys(qMapErr).forEach(k => {
                        if (_isSafeSyncKey(k) && Object.hasOwn(qMapErr, k) && _normalizeSyncStoreKey(qMapErr[k]?.storeCode || k) === normTargetKey) {
                            delete qMapErr[k];
                        }
                    });
                    const latestGenErr = (typeof window !== 'undefined' && window._syncQueueGenByStore)
                        ? (window._syncQueueGenByStore[normTargetKey] || 0)
                        : dispatchGen;
                    if (rejectReason === 'TENANT_MISMATCH') {
                        const fullPreBatchPayload = {
                            ...(latestGenErr === dispatchGen && existingBucket && typeof existingBucket === 'object' ? existingBucket : {}),
                            ...(preservedRestrictedFields || {}),
                            ...finalPayload,
                            ...(hasMoreQueuedBatches ? { history: fullPreBatchHistory } : {})
                        };
                        const tenantConcurrentRem = (latestGenErr !== dispatchGen && existingBucket)
                            ? _subtractCommittedFromQueue(existingBucket, fullPreBatchPayload)
                            : null;
                        const hasTenantConcurrentRem = Boolean(
                            tenantConcurrentRem &&
                            Object.keys(tenantConcurrentRem).some(k => k !== 'storeCode' && k !== 'ownerEmail')
                        );
                        _recordSyncDeadLetterEntry({
                            storeCode: targetStoreCode,
                            status: 403,
                            reason: rejectReason,
                            error: errBody?.error || 'Tenant mismatch (403)',
                            payload: fullPreBatchPayload
                        });
                        if (hasTenantConcurrentRem && _isSafeSyncKey(qKey)) {
                            qMapErr[qKey] = { ...tenantConcurrentRem, storeCode: targetStoreCode };
                        }
                        writeOfflineSyncQueueMap(qMapErr);
                        return false;
                    }
                    const liveErrBucket = (latestGenErr !== dispatchGen && existingBucket)
                        ? existingBucket
                        : (hasMoreQueuedBatches ? { storeCode: targetStoreCode, history: fullPreBatchHistory } : null);
                    const concurrentRemainder = liveErrBucket
                        ? _subtractCommittedFromQueue(liveErrBucket, finalPayload)
                        : null;
                    const hasConcurrentRem = Boolean(
                        concurrentRemainder &&
                        Object.keys(concurrentRemainder).some(k => k !== 'storeCode' && k !== 'ownerEmail')
                    );
                    if (!sentHadRestrictedKeys) {
                        // Even operational-only payload was rejected with 403: dead-letter rejected payload,
                        // purge any dead-lettered history from billnaw_unsynced_orders, and preserve remaining batches / concurrently queued newer work.
                        _recordSyncDeadLetterEntry({
                            storeCode: targetStoreCode,
                            status: 403,
                            reason: rejectReason || 'FORBIDDEN',
                            error: errBody?.error || 'Operational payload rejected (403)',
                            payload: finalPayload
                        });
                        if (_isSafeSyncKey(qKey)) {
                            if (hasConcurrentRem && preservedRestrictedFields) {
                                qMapErr[qKey] = { ...preservedRestrictedFields, ...concurrentRemainder, storeCode: targetStoreCode };
                            } else if (hasConcurrentRem) {
                                qMapErr[qKey] = { ...concurrentRemainder, storeCode: targetStoreCode };
                            } else if (preservedRestrictedFields) {
                                qMapErr[qKey] = { ...preservedRestrictedFields, storeCode: targetStoreCode };
                            }
                        }
                        writeOfflineSyncQueueMap(qMapErr);
                        return false;
                    }
                    const restrictedDrop = {};
                    ['staff', 'replaceStaff', 'deletedStaffId', 'deletedStaffIds', 'profile', 'menu', 'categories', 'menuVersion', 'deletedMenuIds', 'deletedMenuNames', 'stockModifiedIds', 'replaceMenu', 'expenses', 'dailyReport'].forEach(rk => {
                        if (finalPayload[rk] !== undefined) restrictedDrop[rk] = finalPayload[rk];
                    });
                    if (Object.keys(restrictedDrop).length > 0) {
                        _recordSyncDeadLetterEntry({
                            storeCode: targetStoreCode,
                            status: 403,
                            reason: rejectReason || 'PERMISSION_DENIED',
                            error: errBody?.error || 'Restricted sync payload rejected (403)',
                            payload: { storeCode: targetStoreCode, ...restrictedDrop }
                        });
                    }
                    const preBatchSafeBase = hasMoreQueuedBatches
                        ? { ...stripRestrictedSyncPayloadKeys(finalPayload), history: fullPreBatchHistory }
                        : stripRestrictedSyncPayloadKeys(finalPayload);
                    const safeQueuedPart = stripRestrictedSyncPayloadKeys({
                        ...preBatchSafeBase,
                        ...(existingBucket && typeof existingBucket === 'object' ? stripRestrictedSyncPayloadKeys(existingBucket) : {})
                    });
                    const hasSafeOps = Boolean(
                        safeQueuedPart.tables || safeQueuedPart.history || safeQueuedPart.kots ||
                        safeQueuedPart.stockDeltas || safeQueuedPart.stockUpdates || safeQueuedPart.customers ||
                        safeQueuedPart.khata
                    );
                    if (_isSafeSyncKey(qKey)) {
                        if (hasSafeOps && preservedRestrictedFields) {
                            qMapErr[qKey] = { ...preservedRestrictedFields, ...safeQueuedPart, storeCode: targetStoreCode };
                        } else if (hasSafeOps) {
                            qMapErr[qKey] = safeQueuedPart;
                        } else if (preservedRestrictedFields) {
                            qMapErr[qKey] = { ...preservedRestrictedFields, storeCode: targetStoreCode };
                        }
                    }
                    writeOfflineSyncQueueMap(qMapErr);
                }
                return false;
            } else {
                const httpStatus = res ? res.status : 0;
                const syncErr = new Error(`Sync HTTP ${httpStatus || 'unknown'}`);
                syncErr.httpStatus = httpStatus;
                throw syncErr;
            }
        } catch (err) {
            if (timeoutId) clearTimeout(timeoutId);
            if (!_isSyncContextValid(mySyncEpoch)) {
                return false;
            }
            console.warn('[BACKEND SYNC] Network defer / offline:', err.message);
            const preErrSeq = _offlineQueueWriteSeq;
            const preErrLsRaw = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_offline_sync_queue') || '') : '';
            const preErrLsMap = readOfflineSyncQueueMap();
            const qMapErr = await _readOfflineSyncQueueMapWithIdbFallback();
            if (!_isSyncContextValid(mySyncEpoch)) {
                return false;
            }
            const postErrSeq = _offlineQueueWriteSeq;
            const postErrLsRaw = (typeof localStorage !== 'undefined') ? (localStorage.getItem('billnaw_offline_sync_queue') || '') : '';
            const mergedErrMap = _resolvePostAwaitQueueMap(qMapErr, preErrSeq, preErrLsRaw, preErrLsMap, postErrSeq, postErrLsRaw, readOfflineSyncQueueMap());
            const qKey = Object.keys(mergedErrMap).find(k =>
                _isSafeSyncKey(k) && _normalizeSyncStoreKey(mergedErrMap[k]?.storeCode || k) === normTargetKey
            ) || existingQueueKey || targetStoreCode;
            if (_isSafeSyncKey(qKey)) {
                // finalPayload was persisted to qMap before fetch; preserve concurrent updates without doubling stockDeltas
                let nextErrBucket = (Object.hasOwn(mergedErrMap, qKey) && mergedErrMap[qKey] && typeof mergedErrMap[qKey] === 'object') ? { ...mergedErrMap[qKey] } : { ...finalPayload };
                if (preservedRestrictedFields) {
                    nextErrBucket = { ...preservedRestrictedFields, ...nextErrBucket, storeCode: targetStoreCode };
                }
                mergedErrMap[qKey] = nextErrBucket;
                writeOfflineSyncQueueMap(mergedErrMap);
            }
            const isOnlineNow = (typeof navigator === 'undefined') || navigator.onLine !== false;
            const errStatus = Number(err && err.httpStatus) || 0;
            if (isOnlineNow && errStatus === 429) {
                setCloudSyncStatus('offline', 'Server Busy (Queued Locally)');
            } else if (isOnlineNow && errStatus >= 500) {
                setCloudSyncStatus('offline', 'Sync Delayed (Queued Locally)');
            } else {
                setCloudSyncStatus('offline', 'Offline (Saved Locally)');
            }
        } finally {
            if (typeof window !== 'undefined') {
                window._inFlightBackendSyncCount = Math.max(0, (Number(window._inFlightBackendSyncCount) || 1) - 1);
                if (window._inFlightBackendSyncCount === 0 && typeof window.dispatchEvent === 'function') {
                    window.dispatchEvent(new CustomEvent('billnaw:backend-sync-idle'));
                }
            }
        }
        return false;
    };

    const doSync = (targetStoreCode = activeStoreCode, wantImmediate = false, useOfflineSnapshot = false) => {
        const mySyncEpoch = _backendSyncSessionEpoch;
        const normTargetKey = _normalizeSyncStoreKey(targetStoreCode);
        if (inFlightBackendSyncByStore[normTargetKey]) {
            if (wantImmediate) pendingImmediateDrainByStore[normTargetKey] = true;
            if (useOfflineSnapshot) pendingOfflineFlushByStore[normTargetKey] = true;
            if (!followUpBackendSyncByStore[normTargetKey]) {
                followUpBackendSyncByStore[normTargetKey] = inFlightBackendSyncByStore[normTargetKey]
                    .catch(() => false)
                    .then((inFlightOk) => {
                        if (mySyncEpoch !== _backendSyncSessionEpoch) {
                            return false;
                        }
                        const hasQueued = Boolean(
                            pendingBackendSyncByStore[normTargetKey] &&
                            Object.keys(pendingBackendSyncByStore[normTargetKey]).length > 0
                        );
                        const hasOfflinePending = Boolean(pendingOfflineFlushByStore[normTargetKey]);
                        const shouldDrainNow = Boolean(pendingImmediateDrainByStore[normTargetKey]);
                        delete followUpBackendSyncByStore[normTargetKey];
                        delete pendingOfflineFlushByStore[normTargetKey];
                        if (!hasQueued && !hasOfflinePending) {
                            delete pendingImmediateDrainByStore[normTargetKey];
                            return Boolean(inFlightOk);
                        }
                        if (shouldDrainNow || hasOfflinePending) {
                            delete pendingImmediateDrainByStore[normTargetKey];
                            return doSync(targetStoreCode, true, !hasQueued && hasOfflinePending);
                        }
                        if (!backendSyncTimers[normTargetKey]) {
                            const debounceMs = (typeof _shouldDirectWriteFirestoreSdk === 'function' && _shouldDirectWriteFirestoreSdk()) ? 1200 : 250;
                            backendSyncTimers[normTargetKey] = setTimeout(() => {
                                delete backendSyncTimers[normTargetKey];
                                doSync(targetStoreCode, false, false);
                            }, debounceMs);
                        }
                        return true;
                    });
            }
            return followUpBackendSyncByStore[normTargetKey];
        }

        const activePromise = (async () => {
            try {
                return await _executeSingleSync(targetStoreCode, useOfflineSnapshot);
            } finally {
                if (inFlightBackendSyncByStore[normTargetKey] === activePromise) {
                    delete inFlightBackendSyncByStore[normTargetKey];
                }
            }
        })();
        inFlightBackendSyncByStore[normTargetKey] = activePromise;
        return activePromise;
    };

    if (immediate) {
        return await doSync(activeStoreCode, true, isFromOfflineQueue);
    } else {
        if (backendSyncTimers[normActiveStoreKey]) clearTimeout(backendSyncTimers[normActiveStoreKey]);
        // Coalesce rapid non-critical taps: 250ms when Backend REST is the primary live writer, 1200ms only during dual SDK writes
        const debounceMs = (typeof _shouldDirectWriteFirestoreSdk === 'function' && _shouldDirectWriteFirestoreSdk()) ? 1200 : 250;
        backendSyncTimers[normActiveStoreKey] = setTimeout(() => {
            delete backendSyncTimers[normActiveStoreKey];
            doSync(activeStoreCode, false, isFromOfflineQueue);
        }, debounceMs);
        return true;
    }
}
window.dispatchBackendStoreSync = dispatchBackendStoreSync;

async function flushPendingBackendSyncs() {
    try {
        let allOk = true;
        const storeKeys = Object.keys(pendingBackendSyncByStore || {});
        for (const sc of storeKeys) {
            if (backendSyncTimers[sc]) {
                clearTimeout(backendSyncTimers[sc]);
                delete backendSyncTimers[sc];
            }
            const pending = pendingBackendSyncByStore[sc];
            if (pending && Object.keys(pending).length > 0) {
                const ok = await dispatchBackendStoreSync(pending, true).catch(() => false);
                if (ok === false) allOk = false;
            }
        }
        if (typeof flushOfflineSyncQueue === 'function') {
            const flushOk = await flushOfflineSyncQueue(true).catch(() => false);
            if (flushOk === false) allOk = false;
        }
        const q = (typeof readOfflineSyncQueueMap === 'function') ? readOfflineSyncQueueMap() : {};
        if (q && Object.keys(q).length > 0) {
            return false;
        }
        if (typeof localStorage !== 'undefined') {
            const rawUnsynced = localStorage.getItem('billnaw_unsynced_orders');
            if (rawUnsynced) {
                const parsedUnsynced = JSON.parse(rawUnsynced);
                if (Array.isArray(parsedUnsynced) && parsedUnsynced.length > 0) {
                    return false;
                }
            }
        }
        if (typeof _inMemoryUnsyncedOrders !== 'undefined' && Array.isArray(_inMemoryUnsyncedOrders) && _inMemoryUnsyncedOrders.length > 0) {
            return false;
        }
        return allOk;
    } catch (_) {
        return false;
    }
}
window.flushPendingBackendSyncs = flushPendingBackendSyncs;

let _offlineQueueRetryCount = 0;
let _offlineQueueBackoffMs = 0;
let _offlineQueueNextRetryAt = 0;
let _offlineQueueFlushPromise = null;
let _offlineOnlineListenerAttached = false;

function _attachOfflineOnlineListener() {
    if (_offlineOnlineListenerAttached || typeof window === 'undefined' || !window.addEventListener) return;
    _offlineOnlineListenerAttached = true;
    window.addEventListener('online', () => {
        _offlineQueueNextRetryAt = 0;
        if (typeof setCloudSyncStatus === 'function') {
            setCloudSyncStatus('syncing', 'Reconnected • Syncing...');
        }
        // Stagger reconnect flush across 10+ shop terminals (500ms-3000ms jitter) to prevent thundering herd
        const jitterMs = 500 + Math.floor(Math.random() * 2500);
        setTimeout(() => {
            if (typeof flushOfflineSyncQueue === 'function') {
                flushOfflineSyncQueue(true).catch(() => {});
            }
        }, jitterMs);
    });
    window.addEventListener('offline', () => {
        if (typeof setCloudSyncStatus === 'function') {
            setCloudSyncStatus('offline', 'Offline (Saved Locally)');
        }
    });
}
_attachOfflineOnlineListener();

async function flushOfflineSyncQueue(forceImmediate = false) {
    if (!forceImmediate && _offlineQueueNextRetryAt > Date.now()) {
        return false;
    }
    if (_offlineQueueFlushPromise) {
        return _offlineQueueFlushPromise;
    }
    _offlineQueueFlushPromise = _executeOfflineSyncQueueFlush();
    try {
        return await _offlineQueueFlushPromise;
    } finally {
        _offlineQueueFlushPromise = null;
    }
}

function _getOrderSortTimestamp(o) {
    if (!o || typeof o !== 'object') return 0;
    const rawTs = o.created_at || o.createdAt || o.settled_at || o.updatedAt;
    if (typeof rawTs === 'number' && Number.isFinite(rawTs) && rawTs > 0) return rawTs;
    if (rawTs) {
        const parsed = Date.parse(rawTs);
        if (Number.isFinite(parsed) && parsed > 0) return parsed;
    }
    const idPrefix = parseInt(String(o.id || ''), 10);
    if (Number.isFinite(idPrefix) && idPrefix > 0) return idPrefix;
    return Number(o.billNo || o.bill_no || 0) || 0;
}
window._getOrderSortTimestamp = _getOrderSortTimestamp;

async function _flushUnsyncedOfflineOrders(activeStoreCode) {
    if (!activeStoreCode || typeof localStorage === 'undefined' || typeof dispatchBackendStoreSync !== 'function') return true;
    try {
        let list = Array.isArray(_inMemoryUnsyncedOrders) ? [..._inMemoryUnsyncedOrders] : [];
        if (list.length === 0) {
            const rawUnsynced = localStorage.getItem('billnaw_unsynced_orders');
            list = rawUnsynced ? JSON.parse(rawUnsynced) : [];
        }
        if ((!Array.isArray(list) || list.length === 0) && typeof idb !== 'undefined' && idb && typeof idb.get === 'function') {
            try {
                const idbBackup = await idb.get('billnaw_unsynced_orders_backup');
                if (Array.isArray(idbBackup) && idbBackup.length > 0) list = idbBackup;
            } catch (_) {}
        }
        if (!Array.isArray(list) || list.length === 0) return true;
        const scUpper = String(activeStoreCode).trim().toUpperCase();
        const mine = list
            .filter(o => !o._storeCode || String(o._storeCode).trim().toUpperCase() === scUpper)
            .sort((a, b) => _getOrderSortTimestamp(a) - _getOrderSortTimestamp(b));
        if (mine.length === 0) return true;
        let allOk = true;
        for (let i = 0; i < mine.length; i += 50) {
            const batch = mine.slice(i, i + 50);
            const ok = await dispatchBackendStoreSync({ history: batch, storeCode: activeStoreCode }, true);
            if (ok) {
                _markOrdersSyncedFromLocalLedger(batch);
            } else {
                allOk = false;
                break;
            }
        }
        return allOk;
    } catch (_) {
        return false;
    }
}

async function _executeOfflineSyncQueueFlush() {
    try {
        if (typeof canAccessStoreData === 'function' && !canAccessStoreData()) {
            return false;
        }
        const activeStoreCode = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
                                localStorage.getItem('billnaw_store_code') ||
                                localStorage.getItem('billnaw_shop_code') ||
                                (shopProfile && (shopProfile.storeCode || shopProfile.id)) ||
                                null;
        if (!activeStoreCode) return false;

        let qMap = readOfflineSyncQueueMap();
        if ((!qMap || Object.keys(qMap).length === 0) && typeof idb !== 'undefined' && idb && typeof idb.get === 'function') {
            try {
                const idbQueue = await idb.get('billnaw_offline_sync_queue_backup');
                if (idbQueue && typeof idbQueue === 'object' && Object.keys(idbQueue).length > 0) {
                    qMap = idbQueue;
                }
            } catch (_) {}
        }
        let matchedKey = Object.keys(qMap).find(k => {
            const entry = qMap[k];
            if (!entry || typeof entry !== 'object') return false;
            const entryCode = String(entry.storeCode || k || '').trim().toUpperCase();
            return entryCode !== '' && entryCode === String(activeStoreCode).trim().toUpperCase();
        });
        if (!matchedKey) {
            const unsyncedOk = await _flushUnsyncedOfflineOrders(activeStoreCode);
            if (unsyncedOk) {
                _offlineQueueRetryCount = 0;
                _offlineQueueBackoffMs = 0;
                _offlineQueueNextRetryAt = 0;
            } else {
                _offlineQueueRetryCount = Math.min(6, _offlineQueueRetryCount + 1);
                const baseBackoff = Math.min(60000, 2000 * Math.pow(2, _offlineQueueRetryCount - 1));
                _offlineQueueBackoffMs = Math.round(baseBackoff * (0.75 + Math.random() * 0.5));
                _offlineQueueNextRetryAt = Date.now() + _offlineQueueBackoffMs;
            }
            return unsyncedOk;
        }

        let matchedEntry = qMap[matchedKey];
        if (matchedEntry && typeof matchedEntry === 'object' && Object.keys(matchedEntry).length > 0) {
            console.info(`[OFFLINE SYNC] Resuming connectivity: flushing queued changes for ${activeStoreCode} to cloud...`);
            let syncResult = false;
            let flushedMenuMetaEntry = (matchedEntry.menu || matchedEntry.menuVersion || matchedEntry.categories) ? matchedEntry : null;
            for (let batchPass = 0; batchPass < 100; batchPass++) {
                const prevHistLen = Array.isArray(matchedEntry.history) ? matchedEntry.history.length : 0;
                syncResult = await dispatchBackendStoreSync({ ...matchedEntry, storeCode: activeStoreCode }, true, { fromQueue: true });
                if (!syncResult) break;
                if (prevHistLen > 50) {
                    const nextQMap = readOfflineSyncQueueMap();
                    const nextKey = Object.keys(nextQMap).find(k => {
                        const entry = nextQMap[k];
                        if (!entry || typeof entry !== 'object') return false;
                        const entryCode = String(entry.storeCode || k || '').trim().toUpperCase();
                        return entryCode !== '' && entryCode === String(activeStoreCode).trim().toUpperCase();
                    });
                    const nextEntry = nextKey ? nextQMap[nextKey] : null;
                    const nextHistLen = Array.isArray(nextEntry?.history) ? nextEntry.history.length : 0;
                    if (nextKey && nextEntry && nextHistLen > 0 && nextHistLen < prevHistLen) {
                        matchedKey = nextKey;
                        matchedEntry = nextEntry;
                        if (!flushedMenuMetaEntry && (matchedEntry.menu || matchedEntry.menuVersion || matchedEntry.categories)) {
                            flushedMenuMetaEntry = matchedEntry;
                        }
                        continue;
                    }
                }
                break;
            }
            if (syncResult) {
                const unsyncedOk = await _flushUnsyncedOfflineOrders(activeStoreCode);
                if (unsyncedOk) {
                    _offlineQueueRetryCount = 0;
                    _offlineQueueBackoffMs = 0;
                    _offlineQueueNextRetryAt = 0;
                } else {
                    _offlineQueueRetryCount = Math.min(6, _offlineQueueRetryCount + 1);
                    _offlineQueueBackoffMs = Math.min(60000, 2000 * Math.pow(2, _offlineQueueRetryCount - 1));
                    _offlineQueueNextRetryAt = Date.now() + _offlineQueueBackoffMs;
                }
                const activeStaffObj = (typeof window !== 'undefined' && 'currentStaff' in window)
                ? window.currentStaff
                : (typeof currentStaff !== 'undefined' ? currentStaff : null);
                const normStaffRole = activeStaffObj && activeStaffObj.role ? String(activeStaffObj.role).trim().toLowerCase() : '';
                const pinAuthUntil = Number((typeof window !== 'undefined' && window._menuAdminPinAuthorizedUntil) || (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_admin_pin_auth_until')) || 0);
                const canPublishMenu = normStaffRole === 'admin' || normStaffRole === 'owner' || normStaffRole === 'manager' || normStaffRole === 'cashier' || (pinAuthUntil > Date.now()) || (activeStaffObj && typeof canCurrentStaffManageMenu === 'function' && canCurrentStaffManageMenu());
                const isStrictAdminRole = normStaffRole === 'admin' || normStaffRole === 'owner' || normStaffRole === 'superadmin';
                // If menu/catalog was part of the flushed payload, ensure menu_meta/version (Admin SDK handles non-admin) and peer mesh are notified
                if (canPublishMenu && flushedMenuMetaEntry) {
                    const flushedVer = Number(flushedMenuMetaEntry.menuVersion || localStorage.getItem('billnaw_menu_version') || 1);
                    const flushedMenu = Array.isArray(flushedMenuMetaEntry.menu) ? flushedMenuMetaEntry.menu : (window.menuItems || []);
                    if (isStrictAdminRole && window.firestoreDB && window.firestoreDoc && window.firestoreSetDoc) {
                        try {
                            const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(activeStoreCode) : 'shops';
                            const metaDocRef = window.firestoreDoc(window.firestoreDB, rootCol, activeStoreCode, 'menu_meta', 'version');
                            if (metaDocRef) {
                                window.firestoreSetDoc(metaDocRef, {
                                    version: flushedVer,
                                    itemCount: flushedMenu.length,
                                    updatedAt: new Date().toISOString(),
                                    updatedBy: (typeof currentStaff !== 'undefined' && currentStaff?.name) ? currentStaff.name : 'Admin (Offline Flush)'
                                }, { merge: true }).catch(() => {});
                            }
                        } catch(metaErr) {}
                    }
                    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
                        try {
                            posMeshChannel.postMessage({
                                type: 'MENU_UPDATED',
                                storeCode: activeStoreCode || '',
                                version: flushedVer,
                                menu: flushedMenu,
                                deletedIds: flushedMenuMetaEntry.deletedMenuIds || [],
                                deletedNames: flushedMenuMetaEntry.deletedMenuNames || [],
                                categories: flushedMenuMetaEntry.categories || (typeof menuCategories !== 'undefined' ? menuCategories : undefined)
                            });
                        } catch(e) {}
                    }
                }
                if (typeof unsyncedOk !== 'undefined' && !unsyncedOk) {
                    return false;
                }
            } else {
                _offlineQueueRetryCount = Math.min(6, _offlineQueueRetryCount + 1);
                const baseBackoff = Math.min(60000, 2000 * Math.pow(2, _offlineQueueRetryCount - 1));
                _offlineQueueBackoffMs = Math.round(baseBackoff * (0.75 + Math.random() * 0.5));
                _offlineQueueNextRetryAt = Date.now() + _offlineQueueBackoffMs;
            }
            return syncResult;
        }
        return false;
    } catch (e) {
        _offlineQueueRetryCount = Math.min(6, _offlineQueueRetryCount + 1);
        _offlineQueueBackoffMs = Math.min(60000, 2000 * Math.pow(2, _offlineQueueRetryCount - 1));
        _offlineQueueNextRetryAt = Date.now() + _offlineQueueBackoffMs;
        return false;
    }
}
window.flushOfflineSyncQueue = flushOfflineSyncQueue;

// Proactively reconcile and sync forward existing shop data to Cloud (Netlify & Server)
async function reconcileExistingShopCloudSync() {
    if (typeof window !== 'undefined' && window._v3ResyncFailed) return;
    if (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_pending_clean_resync')) return;
    const storeCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : null;
    if (!storeCode) return;

    // 1. Flush any offline sync queue pending from previous disconnected sessions
    if (typeof flushOfflineSyncQueue === 'function') {
        try { await flushOfflineSyncQueue(); } catch(e) {}
    }

    // 2. If the local client has existing staff or tables (e.g. Amber & Oak with 9 staff, 24 tables),
    // proactively ensure they are synchronized to Cloud Firestore at most once per browser session,
    // and only include Admin-restricted fields (staff/profile) when verified Owner/Admin credentials are active.
    const normReconcileCode = String(storeCode).trim().toUpperCase();
    try {
        if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_reconciled_store') === normReconcileCode) {
            return;
        }
    } catch (_) {}
    const isLockedNow = Boolean(
        (typeof window !== 'undefined' && (window.isTerminalLocked || window._isDefaultBootStaffFallback === true)) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true')
    );
    if (isLockedNow) return;

    const sList = (typeof staffList !== 'undefined' && Array.isArray(staffList)) ? staffList : [];
    const tInfo = (typeof tablesInfo !== 'undefined' && tablesInfo && typeof tablesInfo === 'object') ? tablesInfo : {};
    const hasData = sList.length > 0 || Object.keys(tInfo).length > 0;
    const isAuth = (typeof isStoreAuthenticated === 'function') 
        ? isStoreAuthenticated() 
        : Boolean(localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_shop_session') || localStorage.getItem('billnaw_auth_mode') === 'authenticated');
    const isTemplateMenu = typeof isDefaultTemplateMenu === 'function' ? isDefaultTemplateMenu(menuItems) : false;
    const rawReconcileMenu = (Array.isArray(menuItems) && menuItems.length > 0 && (!isAuth || !isTemplateMenu)) ? menuItems : undefined;
    const safeMenuToSend = Array.isArray(rawReconcileMenu)
        ? rawReconcileMenu.map(item => (typeof sanitizeMenuItemForStorage === 'function' ? sanitizeMenuItemForStorage(item) : item))
        : rawReconcileMenu;

    const activeStaffForReconcile = (typeof window !== 'undefined' && 'currentStaff' in window)
        ? window.currentStaff
        : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const effReconcileRole = _resolveEffectiveSyncRole(activeStaffForReconcile?.role || '');
    const canReconcileAdminFields = effReconcileRole === 'owner' || effReconcileRole === 'admin' || effReconcileRole === 'superadmin';
    const canReconcileMenuFields = canReconcileAdminFields || effReconcileRole === 'manager' || effReconcileRole === 'cashier';

    if (hasData && typeof dispatchBackendStoreSync === 'function') {
        const currentMenuVer = Number(localStorage.getItem('billnaw_menu_version') || (typeof shopProfile !== 'undefined' && shopProfile && shopProfile.menuVersion) || 0) || undefined;
        const delMenuIds = (typeof getDeletedMenuItemIds === 'function') ? getDeletedMenuItemIds() : undefined;
        const delMenuNames = (typeof getDeletedMenuItemNames === 'function') ? getDeletedMenuItemNames() : undefined;
        const reconcilePayload = {
            storeCode,
            tables: Object.keys(tInfo).length > 0 ? tInfo : undefined
        };
        if (canReconcileAdminFields) {
            reconcilePayload.profile = (typeof shopProfile !== 'undefined' && shopProfile) ? shopProfile : undefined;
            reconcilePayload.staff = sList.length > 0 ? sList : undefined;
        }
        if (canReconcileMenuFields && safeMenuToSend) {
            reconcilePayload.menu = safeMenuToSend;
            reconcilePayload.menuVersion = currentMenuVer;
            reconcilePayload.deletedMenuIds = Array.isArray(delMenuIds) && delMenuIds.length > 0 ? delMenuIds : undefined;
            reconcilePayload.deletedMenuNames = Array.isArray(delMenuNames) && delMenuNames.length > 0 ? delMenuNames : undefined;
            reconcilePayload.categories = (typeof menuCategories !== 'undefined' && Array.isArray(menuCategories) && menuCategories.length > 0) ? menuCategories : undefined;
        }
        console.log(`[EXISTING SHOP SYNC] Reconciling shop data for ${storeCode}: ${canReconcileAdminFields ? sList.length : 0} staff, ${Object.keys(tInfo).length} tables`);
        const didReconcile = await dispatchBackendStoreSync(reconcilePayload, true);
        if (didReconcile) {
            try {
                if (typeof sessionStorage !== 'undefined') sessionStorage.setItem('billnaw_reconciled_store', normReconcileCode);
            } catch (_) {}
        }
    }
}
window.reconcileExistingShopCloudSync = reconcileExistingShopCloudSync;

// Smooth Multi-Device Network Recovery Listeners are consolidated inside _attachOfflineOnlineListener()

async function persistAllToFirestore() {
    setCloudSyncStatus('syncing', 'Backing up to Cloud...');
    const sanitizedMenu = Array.isArray(menuItems) ? menuItems.map(item => sanitizeMenuItemForStorage(item)) : menuItems;
    let activeKots = [];
    try {
        const rawK = localStorage.getItem('billnaw_active_kots');
        if (rawK) activeKots = JSON.parse(rawK);
    } catch(e) {}

    const targetStoreCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (shopProfile?.storeCode || null);
    const safeProfile = JSON.parse(JSON.stringify(shopProfile || {}));
    const deletedMenuIds = (typeof getDeletedMenuItemIds === 'function') ? getDeletedMenuItemIds() : [];
    const deletedMenuNames = (typeof getDeletedMenuItemNames === 'function') ? getDeletedMenuItemNames() : [];
    const deletedStaffIds = (typeof getDeletedStaffIds === 'function') ? getDeletedStaffIds() : [];
    const currentMenuVer = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 1);
    const sanitizedStaff = Array.isArray(staffList) ? staffList.map(sanitizeStaffRecordForCloud) : staffList;
    const fullPayload = {
        storeCode: targetStoreCode,
        replaceStaff: true,
        profile: safeProfile,
        staff: sanitizedStaff,
        deletedStaffIds: deletedStaffIds,
        menu: sanitizedMenu,
        menuVersion: currentMenuVer,
        deletedMenuIds: deletedMenuIds,
        deletedMenuNames: deletedMenuNames,
        categories: menuCategories,
        customers: customersList,
        history: Array.isArray(orderHistory) ? orderHistory.slice(0, 50) : [],
        expenses: dailyExpenses,
        tables: tablesInfo,
        kots: Array.isArray(activeKots) ? activeKots.slice(0, 50) : [],
        updatedAt: new Date().toISOString()
    };

    // Layer 1: Client SDK (guarded strictly to tables-only for non-admin staff per Firestore rules)
    if (window.firestoreDB && window.firestoreDoc && window.firestoreSetDoc) {
        try {
            const storeDocRef = getStoreDocRef();
            if (storeDocRef) {
                const activeStaffForPersist = (typeof window !== 'undefined' && 'currentStaff' in window)
                    ? window.currentStaff
                    : (typeof currentStaff !== 'undefined' ? currentStaff : null);
                const effPersistRole = (typeof _resolveEffectiveSyncRole === 'function')
                    ? _resolveEffectiveSyncRole(activeStaffForPersist?.role || '')
                    : String(activeStaffForPersist?.role || '').trim().toLowerCase();
                const isAdminPersist = effPersistRole === 'admin' || effPersistRole === 'owner' || effPersistRole === 'superadmin';
                if (isAdminPersist && _shouldDirectWriteFirestoreSdk()) {
                    await window.firestoreSetDoc(storeDocRef, fullPayload, { merge: true });
                    lastCloudSyncTime = Date.now();
                    setCloudSyncStatus('synced', 'Real-Time Synced');
                } else if (_shouldDirectWriteFirestoreSdk() && fullPayload.tables && typeof fullPayload.tables === 'object') {
                    await window.firestoreSetDoc(storeDocRef, { tables: fullPayload.tables, updatedAt: fullPayload.updatedAt }, { merge: true });
                }
            }
        } catch (e) {
            console.info("⚡ Client SDK write fallback to backend REST sync:", e.message);
        }
    }

    // Layer 2: High-Reliability Server REST Sync
    let didSync = false;
    try {
        const synced = await dispatchBackendStoreSync(fullPayload, true);
        if (synced) {
            lastCloudSyncTime = Date.now();
            setCloudSyncStatus('synced', 'Real-Time Synced');
            didSync = true;
        }
    } catch (err) {
        console.warn("Backend store sync error:", err.message);
        setCloudSyncStatus('offline', 'Local (IndexedDB)');
    }
    return didSync;
}
window.persistAllToFirestore = persistAllToFirestore;

/**
 * Eliminates Firestore SDK + Backend REST double-writes on high-churn entities.
 * When dispatchBackendStoreSync is available, authoritative writes go through Backend REST
 * (which validates RBAC, enforces menuVersion, patches per-table dot masks, and updates subcollections).
 */
function _shouldDirectWriteFirestoreSdk() {
    return Boolean(
        typeof window !== 'undefined' &&
        window.firestoreDB &&
        window.firestoreDoc &&
        window.firestoreSetDoc &&
        (typeof dispatchBackendStoreSync !== 'function' || window.BILLNAW_ALLOW_DUAL_SDK_WRITE === true)
    );
}
if (typeof window !== 'undefined') window._shouldDirectWriteFirestoreSdk = _shouldDirectWriteFirestoreSdk;

function persistKots() {
    let activeKots = [];
    try {
        const rawK = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_active_kots') : null;
        if (rawK) activeKots = JSON.parse(rawK);
    } catch (_) {}
    if (!Array.isArray(activeKots)) activeKots = [];
    const cappedKots = activeKots.slice(0, 50);

    if (_shouldDirectWriteFirestoreSdk() && typeof getStoreDocRef === 'function') {
        try {
            const storeDocRef = getStoreDocRef();
            if (storeDocRef) {
                window.firestoreSetDoc(storeDocRef, { kots: cappedKots, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
            }
        } catch (_) {}
    }
    if (typeof dispatchBackendStoreSync === 'function') {
        return dispatchBackendStoreSync({ kots: cappedKots }, true);
    }
    return Promise.resolve(true);
}
window.persistKots = persistKots;

function persistTables(options = {}) {
    const changedTables = {};
    let hasClearedOrStatusChange = false;
    const hadPrevCache = Object.keys(_lastPersistedTableState || {}).length > 0;

    if (tablesInfo && typeof tablesInfo === 'object') {
        const nowTs = Date.now();
        for (const [tId, tbl] of Object.entries(tablesInfo)) {
            if (!tbl || typeof tbl !== 'object') continue;
            const hasItems = Array.isArray(tbl.items) && tbl.items.length > 0;
            const prevState = _lastPersistedTableState[tId];
            const prevStatus = prevState?.status || '';
            const curHash = _computeTableSyncHash(tbl);

            if (!hasItems && prevState && prevState.hasItems) {
                const monoClearTs = Math.max(nowTs, _parseClientTableTs(tbl.clearedAt), _parseClientTableTs(tbl.updatedAt));
                tbl.clearedAt = monoClearTs;
                tbl.updatedAt = monoClearTs;
                hasClearedOrStatusChange = true;
            } else if (hasItems && (!prevState || prevState.hash !== curHash)) {
                tbl.updatedAt = Math.max(nowTs, _parseClientTableTs(tbl.updatedAt));
            }

            const finalHash = _computeTableSyncHash(tbl);
            if (!prevState || prevState.hash !== finalHash) {
                changedTables[tId] = tbl;
                if (prevStatus !== (tbl.status || '')) {
                    hasClearedOrStatusChange = true;
                }
            }
            _lastPersistedTableState[tId] = { hasItems, status: tbl.status || '', hash: finalHash };
        }
    }

    idb.set('cafe_tables', tablesInfo);

    const changedKeys = Object.keys(changedTables);
    // Skip redundant cloud traffic if nothing actually changed since the last persisted table snapshot
    if (changedKeys.length === 0 && hadPrevCache) {
        return;
    }
    let deltaPayload = changedKeys.length > 0 ? changedTables : tablesInfo;
    // On first write before _lastPersistedTableState is seeded, avoid spraying untouched untimestamped empty boot slots
    if (!hadPrevCache && deltaPayload && typeof deltaPayload === 'object' && Object.keys(deltaPayload).length > 5) {
        const meaningfulDelta = {};
        for (const [tId, tbl] of Object.entries(deltaPayload)) {
            if (!tbl || typeof tbl !== 'object') continue;
            const hasItems = Array.isArray(tbl.items) && tbl.items.length > 0;
            const hasTimestamp = Boolean(tbl.updatedAt || tbl.clearedAt || tbl.savedTime);
            const isNonEmptyStatus = Boolean(tbl.status && tbl.status !== 'empty' && tbl.status !== 'vacant');
            if (hasItems || hasTimestamp || isNonEmptyStatus) {
                meaningfulDelta[tId] = tbl;
            }
        }
        if (Object.keys(meaningfulDelta).length > 0) {
            deltaPayload = meaningfulDelta;
        }
    }
    const syncIso = new Date().toISOString();
    _lastSelfWriteUpdatedAt = syncIso;

    // 1. Lightweight per-table subcollection docs (only when Backend REST sync is unavailable or dual-write explicitly enabled)
    const directSdkActive = _shouldDirectWriteFirestoreSdk();
    if (directSdkActive) {
        _syncTablesSubcollectionDocs(deltaPayload);
        const storeDocRef = getStoreDocRef();
        if (storeDocRef) {
            window.firestoreSetDoc(storeDocRef, {
                tables: deltaPayload,
                updatedAt: syncIso,
                _writerId: _syncClientInstanceId
            }, { merge: true }).catch(() => {});
        }
    }

    // 2. Backend REST delta sync (immediate when REST is the primary live writer or on table clear/status change)
    if (typeof dispatchBackendStoreSync === 'function' && !(options && options.skipSync === true)) {
        const sendImmediate = hasClearedOrStatusChange || !directSdkActive;
        dispatchBackendStoreSync({ tables: deltaPayload }, sendImmediate);
    }

    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
        const scMesh = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        try { posMeshChannel.postMessage({ type: 'TABLES_UPDATED', storeCode: scMesh || '', tables: deltaPayload }); } catch(e) {}
    }
}
window.persistTables = persistTables;

/**
 * Role check for table status updates.
 * Requirement: Cashier or Admin can update table status.
 * @param {object} [staff]
 * @returns {boolean}
 */
function canManageTableStatus(staff) {
    if (typeof window !== 'undefined' && window.isTerminalLocked === true) return false;
    const s = staff || (typeof currentStaff !== 'undefined' ? currentStaff : null) || (typeof window !== 'undefined' ? window.currentStaff : null);
    if (!s || !s.role) {
        const isAuthMode = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
        return !isAuthMode; // Allow unstaffed fallback only in explicit single-user demo mode
    }
    const role = String(s.role).trim().toLowerCase();
    return role === 'admin' || role === 'owner' || role === 'superadmin' || role === 'cashier' || role === 'manager';
}
window.canManageTableStatus = canManageTableStatus;

/**
 * Broadcasts table status/delta updates via Firestore listeners and mesh channel.
 * Saves bandwidth by broadcasting { tableId, status, ... } rather than all tables.
 * @param {string|number} tableId
 * @param {object} tableData
 */
function broadcastTableDelta(tableId, tableData) {
    if (tableId === undefined || tableId === null || !tableData) return;
    const tId = String(tableId);
    if (!_isSafeClientTableId(tId)) return;

    if (!tablesInfo || typeof tablesInfo !== 'object') tablesInfo = {};
    const existingTbl = Object.prototype.hasOwnProperty.call(tablesInfo, tId) ? tablesInfo[tId] : null;
    const nowTs = Math.max(Date.now(), _parseClientTableTs(existingTbl?.updatedAt) + 1);
    tablesInfo[tId] = { ...(existingTbl || {}), ...tableData, id: String(tId), updatedAt: nowTs };
    window.tablesInfo = tablesInfo;

    // 1. Local IndexedDB & delta hash tracking
    _lastPersistedTableState[tId] = {
        hasItems: Array.isArray(tablesInfo[tId].items) && tablesInfo[tId].items.length > 0,
        status: tablesInfo[tId].status || '',
        hash: _computeTableSyncHash(tablesInfo[tId])
    };
    if (typeof idb !== 'undefined' && idb.set) {
        idb.set('cafe_tables', tablesInfo);
    }

    // 2. Direct Firestore Delta (subcollection doc + root merge with self-echo writerId)
    const deltaIso = new Date().toISOString();
    _lastSelfWriteUpdatedAt = deltaIso;
    if (_shouldDirectWriteFirestoreSdk()) {
        _syncTablesSubcollectionDocs({ [tId]: tablesInfo[tId] });
        const storeDocRef = getStoreDocRef();
        if (storeDocRef) {
            window.firestoreSetDoc(storeDocRef, {
                tables: {
                    [tId]: tablesInfo[tId]
                },
                updatedAt: deltaIso,
                _writerId: _syncClientInstanceId
            }, { merge: true }).catch((err) => {
                console.warn('[TABLE DELTA] Firestore write notice:', err?.message || err);
            });
        }
    }

    // 3. Backend REST delta sync
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ tables: { [tId]: tablesInfo[tId] } }, true);
    }

    // 4. POS Mesh Broadcast
    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
        const scDeltaMesh = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        try {
            posMeshChannel.postMessage({
                type: 'TABLE_DELTA',
                storeCode: scDeltaMesh || '',
                tableId: tId,
                tableData: tablesInfo[tId]
            });
        } catch(e) {}
    }

    // 5. Local UI Sync (skip hidden #tables render when on another view)
    if (typeof syncTableUI === 'function') syncTableUI();
    if (_isViewActive('tables') && typeof renderTablesView === 'function') renderTablesView();
    window.dispatchEvent(new CustomEvent('billnaw:table-status-changed', {
        detail: { tableId: tId, status: tablesInfo[tId]?.status, tableData: tablesInfo[tId] }
    }));
}
window.broadcastTableDelta = broadcastTableDelta;

/**
 * Updates a table's status with role-based access check (Cashier or Admin only).
 * Broadcasts delta immediately across Firestore and mesh.
 * @param {string|number} tableId
 * @param {string} newStatus - 'occupied', 'vacant', 'empty', 'booked', 'ready_for_billing', etc.
 * @param {object} [options]
 * @returns {boolean} Whether the status was updated
 */
function updateTableStatus(tableId, newStatus, options = {}) {
    const s = options.staff || (typeof currentStaff !== 'undefined' ? currentStaff : null) || (typeof window !== 'undefined' ? window.currentStaff : null);
    if (!canManageTableStatus(s)) {
        const staffRole = s && s.role ? s.role : 'Server';
        const msg = `Permission denied: ${staffRole} cannot change table status. Only Cashier or Admin can do that.`;
        if (typeof showToast === 'function') {
            showToast(msg, 'warning');
        } else {
            console.warn(msg);
        }
        return false;
    }

    const tId = String(tableId);
    if (!_isSafeClientTableId(tId)) return false;
    if (!tablesInfo || typeof tablesInfo !== 'object') tablesInfo = {};
    const existingCur = Object.prototype.hasOwnProperty.call(tablesInfo, tId) ? tablesInfo[tId] : null;
    const nowStatusTs = Math.max(Date.now(), _parseClientTableTs(existingCur?.updatedAt) + 1);
    const cur = { ...(existingCur || { items: [] }), status: newStatus, updatedAt: nowStatusTs };
    if (newStatus === 'empty' || newStatus === 'vacant') {
        const prevSess = _normalizeClientSessionId(cur.tableSessionId) || _normalizeClientSessionId(cur.orderId) || _normalizeClientSessionId(cur.clearedSessionId) || null;
        cur.items = [];
        cur.occupied = false;
        cur.savedTime = null;
        cur.kotPrintedMap = {};
        cur.tableSessionId = null;
        cur.orderId = null;
        cur.clearedSessionId = prevSess;
        cur.clearedAt = nowStatusTs;
    }
    broadcastTableDelta(tId, cur);
    if (typeof showToast === 'function' && !options.silent) {
        const tName = typeof getTableName === 'function' ? getTableName(tId) : `Table ${tId}`;
        showToast(`${tName} marked ${newStatus.toUpperCase()}`, 'info');
    }
    return true;
}
window.updateTableStatus = updateTableStatus;

function persistMenu(options = {}) { 
    if (typeof markMenuCustomized === 'function') markMenuCustomized();
    if (typeof window !== 'undefined' && Array.isArray(window.menuItems) && window.menuItems.length > 0 && (!Array.isArray(menuItems) || menuItems.length === 0)) {
        menuItems = window.menuItems;
    }
    window.menuItems = menuItems;
    const sanitizedMenu = Array.isArray(menuItems)
        ? menuItems.map(item => sanitizeMenuItemForStorage(item))
        : menuItems;
    // Preserve custom local/offline dish images in local IndexedDB; push sanitizedMenu to cloud to protect Firestore 1MB limit
    idb.set('cafe_menu', menuItems); 
    const deletedIds = (typeof getDeletedMenuItemIds === 'function') ? getDeletedMenuItemIds() : [];
    const deletedNames = (typeof getDeletedMenuItemNames === 'function') ? getDeletedMenuItemNames() : [];

    // Monotonic Menu Version Bump for Zero-Lag Cross-Device Invalidation (epoch-safe across devices)
    const currentVer = Math.max(
        Number(localStorage.getItem('billnaw_menu_version') || 0) || 0,
        Number((shopProfile && shopProfile.menuVersion) || 0) || 0,
        Number((typeof window !== 'undefined' && window.currentMenuVersion) || 0) || 0,
        1
    );
    const newVersion = currentVer + 1;
    localStorage.setItem('billnaw_menu_version', String(newVersion));
    if (shopProfile) shopProfile.menuVersion = newVersion;
    window.currentMenuVersion = newVersion;

    if (_shouldDirectWriteFirestoreSdk()) {
        const storeDocRef = getStoreDocRef();
        if (storeDocRef) {
            window.firestoreSetDoc(storeDocRef, { 
                menu: sanitizedMenu, 
                menuVersion: newVersion, 
                deletedMenuIds: deletedIds, 
                deletedMenuNames: deletedNames,
                updatedAt: new Date().toISOString() 
            }, { merge: true }).catch(() => {});

            // Update lightweight metadata version document (/menu_meta/version)
            try {
                const storeCode = getActiveStoreIdentifier();
                if (storeCode) {
                    const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
                    const metaDocRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode, 'menu_meta', 'version');
                    if (metaDocRef) {
                        window.firestoreSetDoc(metaDocRef, {
                            version: newVersion,
                            itemCount: sanitizedMenu.length,
                            updatedAt: new Date().toISOString(),
                            updatedBy: (typeof currentStaff !== 'undefined' && currentStaff?.name) ? currentStaff.name : 'Admin'
                        }, { merge: true }).catch(() => {});
                    }
                }
            } catch(metaErr) {
                console.warn("[MenuMeta] Metadata version bump warning:", metaErr);
            }
        }
    }
    if (typeof dispatchBackendStoreSync === 'function') {
        const menuSyncPayload = {
            menu: sanitizedMenu,
            menuVersion: newVersion,
            deletedMenuIds: deletedIds,
            deletedMenuNames: deletedNames,
            categories: (typeof menuCategories !== 'undefined' && Array.isArray(menuCategories)) ? menuCategories : undefined
        };
        if (options && Array.isArray(options.stockModifiedIds)) {
            menuSyncPayload.stockModifiedIds = options.stockModifiedIds;
        }
        dispatchBackendStoreSync(menuSyncPayload, true);
    }
    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
        const scMenuMesh = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        try {
            posMeshChannel.postMessage({
                type: 'MENU_UPDATED',
                storeCode: scMenuMesh || '',
                version: newVersion,
                menu: sanitizedMenu,
                deletedIds,
                deletedNames,
                categories: (typeof menuCategories !== 'undefined' && Array.isArray(menuCategories)) ? menuCategories : undefined
            });
        } catch(e) {}
    }
}
window.persistMenu = persistMenu;

function persistCategories() { 
    idb.set('cafe_categories', menuCategories); 
    const currentVer = Math.max(
        Number(localStorage.getItem('billnaw_menu_version') || 0) || 0,
        Number((shopProfile && shopProfile.menuVersion) || 0) || 0,
        Number((typeof window !== 'undefined' && window.currentMenuVersion) || 0) || 0,
        1
    );
    const newVersion = currentVer + 1;
    localStorage.setItem('billnaw_menu_version', String(newVersion));
    if (shopProfile) shopProfile.menuVersion = newVersion;
    window.currentMenuVersion = newVersion;

    if (_shouldDirectWriteFirestoreSdk()) {
        const storeDocRef = getStoreDocRef();
        if (storeDocRef) {
            window.firestoreSetDoc(storeDocRef, { categories: menuCategories, menuVersion: newVersion, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
            try {
                const storeCode = getActiveStoreIdentifier();
                if (storeCode) {
                    const rootCol = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
                    const metaDocRef = window.firestoreDoc(window.firestoreDB, rootCol, storeCode, 'menu_meta', 'version');
                    if (metaDocRef) {
                        window.firestoreSetDoc(metaDocRef, {
                            version: newVersion,
                            itemCount: (Array.isArray(window.menuItems) ? window.menuItems.length : (Array.isArray(menuItems) ? menuItems.length : 0)),
                            updatedAt: new Date().toISOString(),
                            updatedBy: (typeof currentStaff !== 'undefined' && currentStaff?.name) ? currentStaff.name : 'Admin'
                        }, { merge: true }).catch(() => {});
                    }
                }
            } catch(metaErr) {}
        }
    }
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ categories: menuCategories, menuVersion: newVersion }, true);
    }
    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
        const scCatMesh = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        try { posMeshChannel.postMessage({ type: 'CATEGORIES_UPDATED', storeCode: scCatMesh || '', categories: menuCategories, version: newVersion }); } catch(e) {}
    }
}
window.persistCategories = persistCategories;

let _profilePersistGeneration = 0;

async function ensureShopProfileHydrated() {
    const startGen = _profilePersistGeneration;
    if (!shopProfile) shopProfile = {};
    // 0. Supreme Authority: Authenticated session identity
    try {
        const sessionRaw = localStorage.getItem('billnaw_shop_session');
        if (sessionRaw) {
            const session = JSON.parse(sessionRaw);
            if (session && session.shop) {
                if (session.shop.name && session.shop.name !== 'billnaw' && session.shop.name !== 'My Cafe') {
                    shopProfile.name = session.shop.name;
                }
                if (session.shop.logo && !shopProfile.logo) {
                    shopProfile.logo = session.shop.logo;
                }
                if (session.shop.address && !shopProfile.address) {
                    shopProfile.address = session.shop.address;
                }
                if (session.shop.phone && !shopProfile.phone) {
                    shopProfile.phone = session.shop.phone;
                }
                if (session.shop.profile && typeof session.shop.profile === 'object') {
                    const sp = session.shop.profile;
                    if (sp.name && sp.name !== 'billnaw' && sp.name !== 'My Cafe') shopProfile.name = sp.name;
                    if (sp.logo && !shopProfile.logo) shopProfile.logo = sp.logo;
                    if (sp.address && !shopProfile.address) shopProfile.address = sp.address;
                    if (sp.phone && !shopProfile.phone) shopProfile.phone = sp.phone;
                    if (sp.upiId && !shopProfile.upiId) shopProfile.upiId = sp.upiId;
                    if (sp.showQr !== undefined && shopProfile.showQr === undefined) shopProfile.showQr = Boolean(sp.showQr);
                    if (sp.qrMode && !shopProfile.qrMode) shopProfile.qrMode = (String(sp.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
                    if (sp.fssai && !shopProfile.fssai) shopProfile.fssai = sp.fssai;
                    if (sp.gstin && !shopProfile.gstin) shopProfile.gstin = sp.gstin;
                    if (sp.gstMode && !shopProfile.gstMode) shopProfile.gstMode = sp.gstMode;
                    if (sp.defaultGstRate !== undefined && shopProfile.defaultGstRate === undefined) shopProfile.defaultGstRate = Number(sp.defaultGstRate);
                }
                if (session.shop.upiId && !shopProfile.upiId) shopProfile.upiId = session.shop.upiId;
                if (session.shop.showQr !== undefined && shopProfile.showQr === undefined) shopProfile.showQr = Boolean(session.shop.showQr);
                if (session.shop.qrMode && !shopProfile.qrMode) shopProfile.qrMode = (String(session.shop.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
                if (session.shop.fssai && !shopProfile.fssai) shopProfile.fssai = session.shop.fssai;
                if (session.shop.gstin && !shopProfile.gstin) shopProfile.gstin = session.shop.gstin;
            }
            if (session && session.storeCode) {
                shopProfile.storeCode = session.storeCode;
            }
        }
    } catch(e) {}
    // 1. Recover from JSON snapshot in localStorage if fields are missing
    try {
        const lsRaw = localStorage.getItem('billnaw_store_profile');
        if (lsRaw) {
            const parsed = JSON.parse(lsRaw);
            if (parsed && typeof parsed === 'object') {
                if ((!shopProfile.name || shopProfile.name === 'billnaw' || shopProfile.name === 'My Cafe') && parsed.name && parsed.name !== 'billnaw' && parsed.name !== 'My Cafe') shopProfile.name = parsed.name;
                if (!shopProfile.address && parsed.address) shopProfile.address = parsed.address;
                if (!shopProfile.phone && parsed.phone) shopProfile.phone = parsed.phone;
                if (!shopProfile.fssai && parsed.fssai) shopProfile.fssai = parsed.fssai;
                if (!shopProfile.gstin && parsed.gstin) shopProfile.gstin = parsed.gstin;
                if (!shopProfile.upiId && parsed.upiId) shopProfile.upiId = parsed.upiId;
                if (shopProfile.showQr === undefined && parsed.showQr !== undefined) shopProfile.showQr = Boolean(parsed.showQr);
                else if (!shopProfile.showQr && parsed.showQr === true) shopProfile.showQr = true;
                if (!shopProfile.qrMode && parsed.qrMode) shopProfile.qrMode = (String(parsed.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
                if (!shopProfile.logo && parsed.logo) shopProfile.logo = parsed.logo;
                if (!shopProfile.gstMode && parsed.gstMode) shopProfile.gstMode = parsed.gstMode;
                if ((shopProfile.defaultGstRate === undefined || shopProfile.defaultGstRate === null) && parsed.defaultGstRate !== undefined) {
                    shopProfile.defaultGstRate = Number(parsed.defaultGstRate);
                }
            }
        }
    } catch (e) {}

    // 2. Recover from discrete localStorage keys
    try {
        const dName = localStorage.getItem('billnaw_shop_name');
        if ((!shopProfile.name || shopProfile.name === 'billnaw' || shopProfile.name === 'My Cafe') && dName && dName !== 'billnaw' && dName !== 'My Cafe') shopProfile.name = dName;
        const dAddr = localStorage.getItem('billnaw_shop_address');
        if (!shopProfile.address && dAddr) shopProfile.address = dAddr;
        const dPhone = localStorage.getItem('billnaw_shop_phone');
        if (!shopProfile.phone && dPhone) shopProfile.phone = dPhone;
        const dFssai = localStorage.getItem('billnaw_shop_fssai');
        if (!shopProfile.fssai && dFssai) shopProfile.fssai = dFssai;
        const dGstin = localStorage.getItem('billnaw_shop_gstin');
        if (!shopProfile.gstin && dGstin) shopProfile.gstin = dGstin;
        const dUpi = localStorage.getItem('billnaw_shop_upi_id');
        if (!shopProfile.upiId && dUpi) shopProfile.upiId = dUpi;
        const dQr = localStorage.getItem('billnaw_shop_show_qr');
        if (dQr === 'true') shopProfile.showQr = true;
        const dQrMode = localStorage.getItem('billnaw_shop_qr_mode');
        if (!shopProfile.qrMode && (dQrMode === 'normal' || dQrMode === 'dynamic')) shopProfile.qrMode = dQrMode;
        const dLogo = localStorage.getItem('billnaw_shop_logo');
        if (!shopProfile.logo && dLogo) shopProfile.logo = dLogo;
        const dGstMode = localStorage.getItem('billnaw_gst_mode');
        if (!shopProfile.gstMode && dGstMode) shopProfile.gstMode = dGstMode;
        const dGstRate = localStorage.getItem('billnaw_default_gst_rate');
        if ((shopProfile.defaultGstRate === undefined || shopProfile.defaultGstRate === null) && dGstRate !== null && dGstRate !== '') {
            shopProfile.defaultGstRate = parseFloat(dGstRate);
        }
    } catch (e) {}

    // 3. Recover from IndexedDB if still missing logo or profile fields
    if (typeof idb !== 'undefined' && typeof idb.get === 'function') {
        try {
            if (!shopProfile.logo) {
                const idbLogo = await idb.get('cafe_logo');
                if (idbLogo) shopProfile.logo = idbLogo;
            }
            if (!shopProfile.upiId) {
                const idbUpi = await idb.get('cafe_upi_id');
                if (idbUpi) shopProfile.upiId = idbUpi;
            }
            const idbProf = await idb.get('cafe_profile');
            if (_profilePersistGeneration !== startGen) {
                return shopProfile;
            }
            if (idbProf && typeof idbProf === 'object') {
                if ((!shopProfile.name || shopProfile.name === 'billnaw' || shopProfile.name === 'My Cafe') && idbProf.name && idbProf.name !== 'billnaw' && idbProf.name !== 'My Cafe') shopProfile.name = idbProf.name;
                if (!shopProfile.address && idbProf.address) shopProfile.address = idbProf.address;
                if (!shopProfile.phone && idbProf.phone) shopProfile.phone = idbProf.phone;
                if (!shopProfile.fssai && idbProf.fssai) shopProfile.fssai = idbProf.fssai;
                if (!shopProfile.gstin && idbProf.gstin) shopProfile.gstin = idbProf.gstin;
                if (!shopProfile.upiId && idbProf.upiId) shopProfile.upiId = idbProf.upiId;
                if (!shopProfile.showQr && idbProf.showQr === true) shopProfile.showQr = true;
                if (!shopProfile.qrMode && idbProf.qrMode) shopProfile.qrMode = (String(idbProf.qrMode).trim().toLowerCase() === 'normal') ? 'normal' : 'dynamic';
                if (!shopProfile.logo && idbProf.logo) shopProfile.logo = idbProf.logo;
                if (!shopProfile.gstMode && idbProf.gstMode) shopProfile.gstMode = idbProf.gstMode;
                if ((shopProfile.defaultGstRate === undefined || shopProfile.defaultGstRate === null) && idbProf.defaultGstRate !== undefined) {
                    shopProfile.defaultGstRate = Number(idbProf.defaultGstRate);
                }
            }
        } catch (e) {}
    }

    window.shopProfile = shopProfile;
    return shopProfile;
}
window.ensureShopProfileHydrated = ensureShopProfileHydrated;

function persistProfile() { 
    _profilePersistGeneration++;
    if (!shopProfile) shopProfile = {};
    if (!shopProfile.adminPinHash) {
        const savedHash = (typeof localStorage !== 'undefined') ? localStorage.getItem('billnaw_admin_pin_hash') : '';
        shopProfile.adminPinHash = savedHash || '';
    }
    window.shopProfile = shopProfile;
    idb.set('cafe_profile', shopProfile); 
    if (shopProfile.upiId) {
        delete shopProfile.clearUpiId;
        idb.set('cafe_upi_id', shopProfile.upiId);
    } else if (shopProfile.clearUpiId === true) {
        idb.set('cafe_upi_id', '');
    }
    if (shopProfile.logo) {
        delete shopProfile.clearLogo;
        idb.set('cafe_logo', shopProfile.logo);
        if (shopProfile.logo.length * 0.75 > 35840 && typeof resizeAndCompressLogo === 'function') {
            resizeAndCompressLogo(shopProfile.logo, 154, 35840).then(compact => {
                if (compact && compact !== shopProfile.logo) {
                    shopProfile.logo = compact;
                    idb.set('cafe_logo', compact);
                    try { localStorage.setItem('billnaw_shop_logo', compact); } catch(e) {}
                }
            }).catch(() => {});
        }
    } else if (shopProfile.clearLogo === true) {
        idb.set('cafe_logo', '');
    }

    // Quad-Tier Local Persistence: Save JSON (stripping large base64 logos >= 250KB which live in IndexedDB)
    try {
        const lsProfile = (shopProfile && shopProfile.logo && String(shopProfile.logo).length >= 250000)
            ? (() => { const { logo: _omitted, ...rest } = shopProfile; return rest; })()
            : shopProfile;
        localStorage.setItem('billnaw_store_profile', JSON.stringify(lsProfile));
    } catch(e) {
        console.warn('[STORAGE] Profile snapshot local storage defer:', e.message);
    }

    try { if (shopProfile.name) localStorage.setItem('billnaw_shop_name', shopProfile.name); } catch(e) {}
    try { if (shopProfile.phone !== undefined) localStorage.setItem('billnaw_shop_phone', shopProfile.phone || ''); } catch(e) {}
    try { if (shopProfile.address !== undefined) localStorage.setItem('billnaw_shop_address', shopProfile.address || ''); } catch(e) {}
    try { if (shopProfile.fssai !== undefined) localStorage.setItem('billnaw_shop_fssai', shopProfile.fssai || ''); } catch(e) {}
    try { if (shopProfile.gstin !== undefined) localStorage.setItem('billnaw_shop_gstin', shopProfile.gstin || ''); } catch(e) {}
    try { if (shopProfile.upiId !== undefined) localStorage.setItem('billnaw_shop_upi_id', shopProfile.upiId || ''); } catch(e) {}
    try { if (shopProfile.adminPinHash) localStorage.setItem('billnaw_admin_pin_hash', shopProfile.adminPinHash); } catch(e) {}
    try { localStorage.setItem('billnaw_shop_show_qr', shopProfile.showQr ? 'true' : 'false'); } catch(e) {}
    try { localStorage.setItem('billnaw_shop_qr_mode', shopProfile.qrMode === 'normal' ? 'normal' : 'dynamic'); } catch(e) {}
    try { localStorage.setItem('billnaw_gst_mode', shopProfile.gstMode || 'inclusive'); } catch(e) {}
    try { localStorage.setItem('billnaw_default_gst_rate', String(shopProfile.defaultGstRate !== undefined && shopProfile.defaultGstRate !== null ? shopProfile.defaultGstRate : 5)); } catch(e) {}
    try {
        if (shopProfile.logo && shopProfile.logo.length < 250000) {
            localStorage.setItem('billnaw_shop_logo', shopProfile.logo);
        } else {
            // Keep large base64 logos in IndexedDB only so localStorage stays free for offline order/sync queues
            localStorage.removeItem('billnaw_shop_logo');
        }
    } catch(e) {}

    // Keep active authenticated shop session in sync with fresh profile changes (without duplicating base64 logo)
    try {
        const sessRaw = localStorage.getItem('billnaw_shop_session');
        if (sessRaw) {
            const sess = JSON.parse(sessRaw);
            if (sess && typeof sess === 'object') {
                if (!sess.shop) sess.shop = {};
                if (shopProfile.name) sess.shop.name = shopProfile.name;
                if (shopProfile.clearLogo === true || (sess.shop.logo && String(sess.shop.logo).length >= 250000)) {
                    delete sess.shop.logo;
                }
                if (shopProfile.upiId) sess.shop.upiId = shopProfile.upiId;
                else if (shopProfile.clearUpiId === true) sess.shop.upiId = '';
                if (shopProfile.address !== undefined) sess.shop.address = shopProfile.address;
                if (shopProfile.phone !== undefined) sess.shop.phone = shopProfile.phone;
                const { logo: _omittedLogo, ...lightProfile } = shopProfile;
                sess.shop.profile = { ...(sess.shop.profile || {}), ...lightProfile };
                if (sess.shop.profile && sess.shop.profile.logo && String(sess.shop.profile.logo).length >= 250000) {
                    delete sess.shop.profile.logo;
                }
                localStorage.setItem('billnaw_shop_session', JSON.stringify(sess));
            }
        }
    } catch(e) {}

    // Cloud Master Persistence (Sanitized to strip any undefined values so Firestore never rejects)
    if (_shouldDirectWriteFirestoreSdk()) {
        const storeDocRef = getStoreDocRef();
        if (storeDocRef) {
            Object.keys(shopProfile).forEach(k => {
                if (shopProfile[k] === undefined) delete shopProfile[k];
            });
            window.firestoreSetDoc(storeDocRef, { profile: shopProfile, updatedAt: new Date().toISOString() }, { merge: true }).catch(err => {
                console.warn('[FIRESTORE] Error saving profile to cloud:', err);
            });
        }
    }
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ profile: shopProfile });
    }
}
window.persistProfile = persistProfile;

function persistMenuStockDelta(stockUpdates, options = {}) {
    if (!stockUpdates || typeof stockUpdates !== 'object' || Object.keys(stockUpdates).length === 0) return;
    if (typeof idb !== 'undefined' && idb && typeof idb.set === 'function') {
        try { idb.set('cafe_menu', menuItems); } catch (_) {}
    }
    if (typeof dispatchBackendStoreSync === 'function' && !(options && options.skipSync === true)) {
        dispatchBackendStoreSync({ stockUpdates }, false);
    }
}
window.persistMenuStockDelta = persistMenuStockDelta;

function persistCustomersFirebase(newCust = null) {
    idb.set('cafe_customers', customersList);
    if (_shouldDirectWriteFirestoreSdk()) {
        const storeDocRef = getStoreDocRef();
        if (storeDocRef) {
            window.firestoreSetDoc(storeDocRef, { customers: customersList, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
        }
    }
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ customers: customersList });
    }
}
window.persistCustomersFirebase = persistCustomersFirebase;

function _trackUnsyncedOfflineOrder(order) {
    if (!order || isOrderVoided(order) || typeof localStorage === 'undefined') return;
    try {
        const sc = (typeof getActiveStoreIdentifier === 'function') ? (getActiveStoreIdentifier() || '') : '';
        const list = Array.isArray(_inMemoryUnsyncedOrders)
            ? [..._inMemoryUnsyncedOrders]
            : (() => { const raw = localStorage.getItem('billnaw_unsynced_orders'); return raw ? JSON.parse(raw) : []; })();
        const deduped = (Array.isArray(list) ? list : []).filter(o => o && String(o.id) !== String(order.id));
        deduped.unshift({ ...order, _storeCode: sc });
        const bounded = deduped.slice(0, 200);
        const serialized = JSON.stringify(bounded);
        let storedInLs = false;
        try {
            localStorage.setItem('billnaw_unsynced_orders', serialized);
            storedInLs = true;
        } catch (quotaErr) {
            try { localStorage.removeItem('billnaw_shop_logo'); } catch (_) {}
            try {
                localStorage.setItem('billnaw_unsynced_orders', serialized);
                storedInLs = true;
            } catch (retryErr) {
                try { localStorage.removeItem('billnaw_unsynced_orders'); } catch (_) {}
                console.error('[OFFLINE LEDGER] localStorage quota exceeded; mirroring unsynced orders to IndexedDB:', retryErr?.message || retryErr);
            }
        }
        _inMemoryUnsyncedOrders = storedInLs ? null : bounded;
        if (typeof idb !== 'undefined' && idb && typeof idb.set === 'function') {
            try { idb.set('billnaw_unsynced_orders_backup', bounded); } catch (_) {}
        }
    } catch (_) {}
}

function _markOrdersSyncedFromLocalLedger(ordersBatch) {
    if (!Array.isArray(ordersBatch) || ordersBatch.length === 0 || typeof localStorage === 'undefined') return;
    try {
        const syncedIds = new Set(ordersBatch.map(o => o && String(o.id ?? o.billNo ?? '')).filter(Boolean));
        const isMatchedOrder = (o) => {
            if (!o) return false;
            const k1 = o.id !== undefined && o.id !== null ? String(o.id) : '';
            const k2 = o.billNo !== undefined && o.billNo !== null ? String(o.billNo) : '';
            return Boolean((k1 && syncedIds.has(k1)) || (k2 && syncedIds.has(k2)));
        };
        if (Array.isArray(_inMemoryUnsyncedOrders)) {
            const nextMem = _inMemoryUnsyncedOrders.filter(o => o && !isMatchedOrder(o));
            _inMemoryUnsyncedOrders = nextMem.length > 0 ? nextMem : null;
        }
        const raw = localStorage.getItem('billnaw_unsynced_orders');
        let remaining = [];
        if (raw) {
            const list = JSON.parse(raw);
            if (Array.isArray(list) && list.length > 0) {
                remaining = list.filter(o => o && !isMatchedOrder(o));
                if (remaining.length > 0) localStorage.setItem('billnaw_unsynced_orders', JSON.stringify(remaining));
                else localStorage.removeItem('billnaw_unsynced_orders');
            }
        }
        if (typeof idb !== 'undefined' && idb && typeof idb.get === 'function' && typeof idb.set === 'function') {
            idb.get('billnaw_unsynced_orders_backup').then(backupList => {
                if (Array.isArray(backupList) && backupList.length > 0) {
                    const nextBackup = backupList.filter(o => o && !isMatchedOrder(o));
                    idb.set('billnaw_unsynced_orders_backup', nextBackup).catch(() => {});
                }
            }).catch(() => {});
        }
    } catch (_) {}
}

async function persistCheckoutPacket({ tableId = null, tableData = null, newOrder = null, stockUpdates = null, stockDeltas = null, kots = null } = {}) {
    const packet = {};
    if (tableId !== null && tableId !== undefined && tableData && typeof tableData === 'object') {
        packet.tables = { [String(tableId)]: tableData };
    }
    if (newOrder && typeof newOrder === 'object') {
        packet.history = [newOrder];
    }
    if (stockUpdates && typeof stockUpdates === 'object' && Object.keys(stockUpdates).length > 0) {
        packet.stockUpdates = stockUpdates;
    }
    if (stockDeltas && typeof stockDeltas === 'object' && Object.keys(stockDeltas).length > 0) {
        packet.stockDeltas = stockDeltas;
    }
    if (Array.isArray(kots) && kots.length > 0) {
        packet.kots = kots.slice(0, 50);
    }
    if (Object.keys(packet).length === 0) return true;

    // Synchronously persist checkout settlement packet to offline queue BEFORE async network sync or external app jump
    try {
        const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
        if (sc && _isSafeSyncKey(sc)) {
            const qMap = readOfflineSyncQueueMap();
            const existingKey = Object.keys(qMap).find(k => _isSafeSyncKey(k) && String(qMap[k]?.storeCode || k).trim().toUpperCase() === String(sc).trim().toUpperCase()) || sc;
            const prev = (Object.hasOwn(qMap, existingKey) && qMap[existingKey] && typeof qMap[existingKey] === 'object') ? qMap[existingKey] : {};
            const mergedPacket = { ...prev, ...packet, storeCode: sc };
            if ((prev.tables && typeof prev.tables === 'object') || (packet.tables && typeof packet.tables === 'object')) {
                const safeMergedTables = {};
                if (prev.tables && typeof prev.tables === 'object') {
                    for (const [tKey, tVal] of Object.entries(prev.tables)) {
                        if (_isSafeClientTableId(tKey)) safeMergedTables[tKey] = tVal;
                    }
                }
                if (packet.tables && typeof packet.tables === 'object') {
                    for (const [tKey, tVal] of Object.entries(packet.tables)) {
                        if (!_isSafeClientTableId(tKey)) continue;
                        safeMergedTables[tKey] = (safeMergedTables[tKey] !== undefined)
                            ? _mergePendingTableEntry(safeMergedTables[tKey], tVal)
                            : tVal;
                    }
                }
                mergedPacket.tables = safeMergedTables;
            }
            if (prev.stockUpdates && packet.stockUpdates) mergedPacket.stockUpdates = { ...prev.stockUpdates, ...packet.stockUpdates };
            if (prev.stockDeltas && packet.stockDeltas) {
                const combinedDeltas = {};
                for (const [k, v] of Object.entries(prev.stockDeltas)) {
                    if (k !== '__proto__' && k !== 'constructor' && k !== 'prototype') combinedDeltas[k] = v;
                }
                for (const [k, rawD] of Object.entries(packet.stockDeltas)) {
                    if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
                    const prevD = combinedDeltas[k];
                    if (prevD === undefined) {
                        combinedDeltas[k] = rawD;
                    } else {
                        const pv = (prevD && typeof prevD === 'object') ? Number(prevD.delta || 0) : Number(prevD || 0);
                        const nv = (rawD && typeof rawD === 'object') ? Number(rawD.delta || 0) : Number(rawD || 0);
                        const fb = (rawD && typeof rawD === 'object' && rawD.fallbackQty !== undefined)
                            ? rawD.fallbackQty
                            : (prevD && typeof prevD === 'object' ? prevD.fallbackQty : undefined);
                        combinedDeltas[k] = (fb !== undefined) ? { delta: pv + nv, fallbackQty: fb } : (pv + nv);
                    }
                }
                mergedPacket.stockDeltas = combinedDeltas;
            }
            if (Array.isArray(prev.history) && Array.isArray(packet.history)) {
                const hMap = new Map();
                prev.history.forEach(h => { if (h) hMap.set(String(h.id || h.billNo || Math.random()), h); });
                packet.history.forEach(h => { if (h) hMap.set(String(h.id || h.billNo || Math.random()), h); });
                mergedPacket.history = Array.from(hMap.values());
            }
            qMap[existingKey] = mergedPacket;
            writeOfflineSyncQueueMap(qMap);
            // Also reconcile ONLY tables (and drop stale buffered kots) in pendingBackendSyncByStore[normScKey]
            // so a pre-checkout buffered occupied table NEVER overwrites this checkout clear on follow-up,
            // while NEVER duplicating stockDeltas or history (which already live in qMap and would double-deduct!).
            const normScKey = _normalizeSyncStoreKey(sc);
            if (pendingBackendSyncByStore && pendingBackendSyncByStore[normScKey] && typeof pendingBackendSyncByStore[normScKey] === 'object') {
                const pendBucket = pendingBackendSyncByStore[normScKey];
                const nextPend = { ...pendBucket, storeCode: sc };
                if (packet.tables && typeof packet.tables === 'object' && pendBucket.tables && typeof pendBucket.tables === 'object') {
                    const nextPendTables = {};
                    for (const [tKey, tVal] of Object.entries(pendBucket.tables)) {
                        if (_isSafeClientTableId(tKey)) nextPendTables[tKey] = tVal;
                    }
                    for (const [tKey, tVal] of Object.entries(packet.tables)) {
                        if (!_isSafeClientTableId(tKey)) continue;
                        if (nextPendTables[tKey] !== undefined) {
                            nextPendTables[tKey] = _mergePendingTableEntry(nextPendTables[tKey], tVal);
                        }
                    }
                    nextPend.tables = nextPendTables;
                }
                if (Array.isArray(packet.kots) && nextPend.kots !== undefined) {
                    delete nextPend.kots;
                }
                pendingBackendSyncByStore[normScKey] = nextPend;
            }
            // Bump per-store queue generation so any concurrently in-flight POST /api/sync/store-data
            // subtracts only its own committed payload instead of wiping newly persisted checkout packets.
            if (typeof window !== 'undefined') {
                window._syncQueueGenByStore = window._syncQueueGenByStore || {};
                window._syncQueueGenByStore[normScKey] = (window._syncQueueGenByStore[normScKey] || 0) + 1;
            }
        }
    } catch (chkQueueErr) {
        if (typeof console !== 'undefined' && console.warn) {
            console.warn('[CHECKOUT QUEUE] Failed to stage checkout packet in local queue:', chkQueueErr?.message || chkQueueErr);
        }
    }

    if (typeof dispatchBackendStoreSync === 'function') {
        const syncOk = await dispatchBackendStoreSync(packet, true, { fromQueue: true });
        if (syncOk && Array.isArray(packet.history) && packet.history.length > 0) {
            let queuedHist = null;
            try {
                const postQMap = (typeof readOfflineSyncQueueMap === 'function') ? readOfflineSyncQueueMap() : {};
                const scPost = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
                const normScPost = scPost ? _normalizeSyncStoreKey(scPost) : '';
                if (normScPost && postQMap && typeof postQMap === 'object') {
                    const postKey = Object.keys(postQMap).find(k =>
                        _isSafeSyncKey(k) && _normalizeSyncStoreKey(postQMap[k]?.storeCode || k) === normScPost
                    );
                    if (postKey && Array.isArray(postQMap[postKey]?.history)) {
                        queuedHist = postQMap[postKey].history;
                    }
                }
            } catch (_) {}
            const stillQueuedIds = new Set();
            if (Array.isArray(queuedHist)) {
                queuedHist.forEach(h => {
                    if (!h) return;
                    if (h.id !== undefined && h.id !== null && String(h.id) !== '') stillQueuedIds.add(String(h.id));
                    if (h.billNo !== undefined && h.billNo !== null && String(h.billNo) !== '') stillQueuedIds.add(String(h.billNo));
                });
            }
            const flushedOrders = packet.history.filter(o => {
                if (!o) return false;
                const k1 = (o.id !== undefined && o.id !== null && String(o.id) !== '') ? String(o.id) : '';
                const k2 = (o.billNo !== undefined && o.billNo !== null && String(o.billNo) !== '') ? String(o.billNo) : '';
                if (!k1 && !k2) return !Array.isArray(queuedHist) || queuedHist.length === 0;
                return !((k1 && stillQueuedIds.has(k1)) || (k2 && stillQueuedIds.has(k2)));
            });
            if (flushedOrders.length > 0) {
                _markOrdersSyncedFromLocalLedger(flushedOrders);
            }
        }
        return syncOk;
    }
    return true;
}
window.persistCheckoutPacket = persistCheckoutPacket;

async function persistHistoryFirebase(newOrder = null, options = {}) {
    if (newOrder && !isOrderVoided(newOrder)) {
        _trackUnsyncedOfflineOrder(newOrder);
    } 
    if (newOrder && typeof recordHighestBillNumber === 'function') {
        recordHighestBillNumber(newOrder);
    }
    if (typeof pruneClientTransactionalCache === 'function') {
        const histCutoffMs = Date.now() - (10 * 24 * 60 * 60 * 1000);
        const hasExpiredOrder = Array.isArray(window.orderHistory) && window.orderHistory.some(o => !_isRecordWithinRetentionDays(o, histCutoffMs, 'order'));
        const hasExpiredExpense = Array.isArray(window.dailyExpenses) && window.dailyExpenses.some(e => !_isRecordWithinRetentionDays(e, histCutoffMs, 'expense'));
        if (hasExpiredOrder || hasExpiredExpense) {
            pruneClientTransactionalCache(10).catch(() => {});
        }
    }

    // Send single delta order when settling/updating one bill; cap fallback array to 50 for full sync
    const MAX_ROOT_ORDERS = 50;
    const deltaHistoryPayload = newOrder ? [newOrder] : (Array.isArray(orderHistory) ? orderHistory.slice(0, MAX_ROOT_ORDERS) : []);
    const cappedRootHistory = Array.isArray(orderHistory) ? orderHistory.slice(0, MAX_ROOT_ORDERS) : [];
    const skipBackendSync = Boolean(options && options.skipBackendSync === true);

    // For privileged VOID transitions, require explicit backend clearance via /api/invoices/void (with /api/sync/store-data fallback)
    // BEFORE touching BroadcastChannel/UI state (no direct client Firestore void writes — Admin SDK only).
    let syncPromise = skipBackendSync ? Promise.resolve(true) : null;
    if (!skipBackendSync && newOrder && isOrderVoided(newOrder) && typeof dispatchBackendStoreSync === 'function') {
        let syncOk = false;
        let handledByVoidRoute = false;
        if (typeof fetch === 'function') {
            try {
                const { storeCode: voidStoreCode, isDemo: isVoidDemo, headers: voidHeaders } = _resolveBackendSyncContext();
                if (voidStoreCode && !(isVoidDemo && !voidHeaders['x-auth-token'])) {
                    const voidRes = await fetch('/api/invoices/void', {
                        method: 'POST',
                        headers: voidHeaders,
                        body: JSON.stringify({
                            storeCode: voidStoreCode,
                            invoiceId: String(newOrder.id || newOrder.billNo || ''),
                            billNo: newOrder.billNo || undefined,
                            order: newOrder,
                            void_reason: newOrder.void_reason || newOrder.void_audit?.void_reason || 'Cancelled by Manager/Admin',
                            void_audit: newOrder.void_audit || undefined
                        })
                    });
                    if (voidRes && voidRes.status !== 404 && voidRes.status !== 405) {
                        handledByVoidRoute = true;
                        if (typeof window !== 'undefined') window._lastBackendSyncStatus = Number(voidRes.status || 0);
                        let voidJson = null;
                        if (typeof voidRes.json === 'function') {
                            try { voidJson = await voidRes.json(); } catch (_) {}
                        }
                        syncOk = Boolean(voidRes.ok && (!voidJson || voidJson.success !== false));
                        if (syncOk && voidJson && voidJson.liveMetaVersions && typeof voidJson.liveMetaVersions === 'object' && typeof _selfBumpedLiveMetaVersions !== 'undefined') {
                            const normVoidKey = String(voidStoreCode).trim().toUpperCase();
                            const prevSelfV = _selfBumpedLiveMetaVersions[normVoidKey] || {};
                            const nextSelfV = { ...prevSelfV };
                            const voidVerNum = Number(voidJson.liveMetaVersions.voidVersion || 0);
                            if (Number.isFinite(voidVerNum) && voidVerNum > Number(nextSelfV.voidVersion || 0)) {
                                nextSelfV.voidVersion = voidVerNum;
                                _selfBumpedLiveMetaVersions[normVoidKey] = nextSelfV;
                            }
                        }
                    }
                }
            } catch (_) {}
        }
        if (!handledByVoidRoute) {
            syncOk = await dispatchBackendStoreSync({ history: deltaHistoryPayload }, true);
        }
        if (syncOk !== true) {
            return false;
        }
        syncPromise = Promise.resolve(true);
    }

    // Retain 100% full historical orders in local client IndexedDB
    idb.set('cafe_history', orderHistory); 

    const _activeStaffHist = (typeof window !== 'undefined' && 'currentStaff' in window)
        ? window.currentStaff
        : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const _effHistRole = (typeof _resolveEffectiveSyncRole === 'function')
        ? _resolveEffectiveSyncRole(_activeStaffHist?.role || '')
        : String(_activeStaffHist?.role || '').trim().toLowerCase();
    const _isAdminHistRole = _effHistRole === 'admin' || _effHistRole === 'owner' || _effHistRole === 'superadmin';

    if (_shouldDirectWriteFirestoreSdk()) {
        if (_isAdminHistRole) {
            const storeDocRef = getStoreDocRef();
            if (storeDocRef) {
                window.firestoreSetDoc(storeDocRef, { history: cappedRootHistory, updatedAt: new Date().toISOString() }, { merge: true }).catch(() => {});
            }
        }
        // Subcollection archive for decoupled individual invoice creates (void updates are Admin SDK only)
        if (newOrder && !isOrderVoided(newOrder)) {
            try {
                const rawId = String(newOrder.id || newOrder.billNo || '').trim();
                if (rawId && typeof getStoreSubdocRef === 'function') {
                    const invId = rawId.replace(/[\/\s#?]/g, '_');
                    const invDocRef = getStoreSubdocRef('invoices', invId);
                    if (invDocRef) {
                        let safeCreatedAt = newOrder.created_at || newOrder.createdAt || newOrder.settled_at;
                        if (!safeCreatedAt && newOrder.date) {
                            const parsed = Date.parse(newOrder.date);
                            if (Number.isFinite(parsed)) safeCreatedAt = new Date(parsed).toISOString();
                        }
                        if (!safeCreatedAt) safeCreatedAt = new Date().toISOString();

                        const invoiceRecord = {
                            ...newOrder,
                            id: newOrder.id || invId,
                            billNo: newOrder.billNo || invId,
                            created_at: safeCreatedAt,
                            updatedAt: new Date().toISOString(),
                            status: newOrder.status || 'PAID'
                        };
                        window.firestoreSetDoc(invDocRef, invoiceRecord, { merge: true }).catch(() => {});
                    }
                }
            } catch (invErr) {
                console.warn('[INVOICE ARCHIVE] Subdoc archive notice:', invErr?.message || invErr);
            }
        }
    }
    if (!syncPromise) {
        const extraStockDeltas = (options && options.stockDeltas && typeof options.stockDeltas === 'object' && Object.keys(options.stockDeltas).length > 0)
            ? options.stockDeltas
            : null;
        const syncPayload = extraStockDeltas
            ? { history: deltaHistoryPayload, stockDeltas: extraStockDeltas }
            : { history: deltaHistoryPayload };
        syncPromise = (typeof dispatchBackendStoreSync === 'function')
            ? dispatchBackendStoreSync(syncPayload, true).then((ok) => {
                if (ok) _markOrdersSyncedFromLocalLedger(deltaHistoryPayload);
                return ok;
            })
            : Promise.resolve(true);
    }
    if (typeof posMeshChannel !== 'undefined' && posMeshChannel && typeof posMeshChannel.postMessage === 'function') {
        try {
            const sc = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : '';
            posMeshChannel.postMessage({ type: 'HISTORY_UPDATED', storeCode: sc || '', history: orderHistory });
        } catch(e) {}
    }
    return syncPromise;
}
window.persistHistoryFirebase = persistHistoryFirebase;

function persistExpensesFirebase(newExp = null) { 
    idb.set('cafe_expenses', dailyExpenses); 
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ expenses: dailyExpenses });
    }
}
window.persistExpensesFirebase = persistExpensesFirebase;

function persistStaffToFirestore(newStaff = null) {
    idb.set('cafe_staff', staffList);
    try { localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList)); } catch(e) {}
    const deletedStaffIds = (typeof getDeletedStaffIds === 'function') ? getDeletedStaffIds() : [];
    const sanitizedStaffList = Array.isArray(staffList) ? staffList.map(sanitizeStaffRecordForCloud) : staffList;
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ staff: sanitizedStaffList, deletedStaffIds }, true);
    }
}
window.persistStaffToFirestore = persistStaffToFirestore;

function forceCloudSyncNow() {
    setCloudSyncStatus('syncing', 'Force Syncing...');
    showToast("⚡ Uploading store database to Cloud...");
    persistAllToFirestore().then((synced) => {
        const sCount = (typeof staffList !== 'undefined' && Array.isArray(staffList)) ? staffList.length : 0;
        const tCount = (typeof tablesInfo !== 'undefined' && tablesInfo && typeof tablesInfo === 'object') ? Object.keys(tablesInfo).length : 0;
        const mCount = (typeof menuItems !== 'undefined' && Array.isArray(menuItems)) ? menuItems.length : 0;
        if (synced) {
            showToast(`✅ Cloud synchronization complete! (${sCount} Staff, ${tCount} Tables, ${mCount} Menu items)`, 'success');
        } else {
            showToast(`⚠️ Saved locally (${sCount} Staff, ${tCount} Tables). Cloud sync queued.`, 'warning');
        }
        
        try {
            const lastSyncEl = document.getElementById('settingsLastSyncTime');
            if (lastSyncEl) lastSyncEl.innerText = new Date().toLocaleTimeString();
            const staffStat = document.getElementById('syncStatStaff');
            if (staffStat) staffStat.innerText = `Staff: ${sCount}`;
            const tableStat = document.getElementById('syncStatTables');
            if (tableStat) tableStat.innerText = `Tables: ${tCount}`;
            const menuStat = document.getElementById('syncStatMenu');
            if (menuStat) menuStat.innerText = `Menu: ${mCount}`;
        } catch(e) {}
    }).catch(e => {
        showToast("⚠️ Cloud Sync issue: " + e.message, 'warning');
    });
}
window.forceCloudSyncNow = forceCloudSyncNow;

// ============================================================
// 📱 DEVICE PAIRING, STATION PROFILES & ZERO-STORE-DATA GATE (M3)
// ============================================================

function generateDeviceId() {
    if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
        const bytes = new Uint8Array(6);
        crypto.getRandomValues(bytes);
        const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, '0')).join('').toUpperCase();
        return `DEV_${hex}`;
    }
    const hex = Math.random().toString(16).substring(2, 14).toUpperCase().padEnd(12, '0');
    return `DEV_${hex}`;
}
window.generateDeviceId = generateDeviceId;

function generatePairingCode() {
    return String(Math.floor(100000 + Math.random() * 900000));
}
window.generatePairingCode = generatePairingCode;

function getOrCreateDeviceId() {
    let devId = localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id');
    if (!devId || !/^DEV_[A-Za-z0-9_]{6,32}$/.test(devId)) {
        devId = generateDeviceId();
        try {
            localStorage.setItem('billnaw_device_id', devId);
            localStorage.setItem('bongbhoj_device_id', devId);
        } catch (e) {}
    }
    return devId;
}
window.getOrCreateDeviceId = getOrCreateDeviceId;

function isStoreAuthenticated() {
    try {
        if (typeof localStorage === 'undefined') return true;
        const activeToken = localStorage.getItem('billnaw_auth_token') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_auth_token') : null);
        const authMode = localStorage.getItem('billnaw_auth_mode');
        return Boolean((activeToken && authMode === 'authenticated') || authMode === 'demo');
    } catch (e) {
        return false;
    }
}
window.isStoreAuthenticated = isStoreAuthenticated;

async function verifyDeviceAuthorizationOnLogin(storeCode) {
    const myDevId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
    
    // Check if this physical device is already marked as master
    if (localStorage.getItem('billnaw_is_master') === 'true' && localStorage.getItem('billnaw_device_status') === 'AUTHORIZED') {
        if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
        return;
    }

    try {
        let devices = window.authorizedDevices || [];
        if ((!devices || devices.length === 0) && window.firestoreDB && window.firestoreCollection && window.firestoreGetDocs && typeof getStoreSubcollectionRef === 'function') {
            const devicesColRef = getStoreSubcollectionRef('devices', storeCode);
            if (devicesColRef) {
                const snap = await window.firestoreGetDocs(devicesColRef);
                devices = [];
                snap.forEach(d => devices.push({ id: d.id, ...d.data() }));
                window.authorizedDevices = devices;
            }
        }

        const myRecord = Array.isArray(devices) ? devices.find(d => d.deviceId === myDevId || d.id === myDevId) : null;
        if (myRecord) {
            if (myRecord.status === 'REVOKED') {
                await handleDeviceRevocation(myRecord);
                return;
            }
            if (myRecord.isMaster === true || myRecord.status === 'AUTHORIZED') {
                if (myRecord.isMaster && typeof setMasterTerminal === 'function') setMasterTerminal(true);
                localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
                if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
                return;
            } else if (myRecord.status === 'PENDING') {
                // Auto-authorize store-authenticated terminal & register passively for admin audit
                localStorage.setItem('billnaw_is_master', 'false');
                localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
                localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
                if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
                registerDeviceToCloud(myDevId, myRecord.deviceName || detectDefaultDeviceName(myDevId), false);
                return;
            }
        }

        // No record exists for this device yet in cloud
        const otherActiveMaster = Array.isArray(devices) && devices.find(d => (d.deviceId !== myDevId && d.id !== myDevId) && (d.isMaster === true || d.status === 'AUTHORIZED'));
        if (!otherActiveMaster && (!devices || devices.length === 0)) {
            // First device for this store -> becomes Master Admin Terminal
            if (typeof setMasterTerminal === 'function') setMasterTerminal(true);
            localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
            localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
            if (typeof registerMasterDeviceToCloud === 'function') registerMasterDeviceToCloud(myDevId);
            if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
        } else {
            // Secondary terminal is authenticated via store credentials: auto-authorize & register passively for admin audit
            localStorage.setItem('billnaw_is_master', 'false');
            localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
            localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
            const devName = localStorage.getItem('billnaw_station_name') || detectDefaultDeviceName(myDevId);
            if (typeof registerDeviceToCloud === 'function') registerDeviceToCloud(myDevId, devName, false);
            if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
        }
    } catch (e) {
        console.warn('verifyDeviceAuthorizationOnLogin notice:', e);
    }
}
window.verifyDeviceAuthorizationOnLogin = verifyDeviceAuthorizationOnLogin;

function isMasterTerminal() {
    const isMasterStored = localStorage.getItem('billnaw_is_master');
    if (isMasterStored === 'true') return true;
    if (isMasterStored === 'false') return false;

    // Do NOT auto-promote to master if not explicitly declared true.
    // Check if this device is explicitly registered as Master in cloud records
    const devices = window.authorizedDevices || [];
    const myDevId = (typeof getOrCreateDeviceId === 'function') ? getOrCreateDeviceId() : (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id')) : null);
    const isConfirmedMaster = Array.isArray(devices) && devices.some(d => (d.deviceId === myDevId || d.id === myDevId) && d.isMaster === true);

    if (isConfirmedMaster) {
        setMasterTerminal(true);
        return true;
    }
    return false;
}
window.isMasterTerminal = isMasterTerminal;

function isSecondaryTerminal() {
    if (typeof isMasterTerminal === 'function') {
        return !isMasterTerminal();
    }
    return localStorage.getItem('billnaw_is_master') === 'false';
}
window.isSecondaryTerminal = isSecondaryTerminal;

async function registerMasterDeviceToCloud(deviceId) {
    try {
        await dispatchBackendDeviceSync('register', {
            deviceId,
            deviceName: 'Master Admin Terminal',
            stationProfile: 'BILLING_COUNTER',
            status: 'AUTHORIZED',
            isMaster: true,
            registeredAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString()
        });
    } catch (e) {
        console.warn('[DevicePairing] Master device cloud registration notice:', e.message);
    }
}
window.registerMasterDeviceToCloud = registerMasterDeviceToCloud;

function detectDefaultDeviceName(devId) {
    const isMobile = (typeof navigator !== 'undefined') && /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i.test(navigator.userAgent || '');
    const shortId = (devId || '').slice(-4).toUpperCase() || 'POS';
    return isMobile ? `Mobile Terminal (${shortId})` : `Counter Terminal (${shortId})`;
}
window.detectDefaultDeviceName = detectDefaultDeviceName;

async function registerDeviceToCloud(deviceId, deviceName, isMaster = false) {
    try {
        await dispatchBackendDeviceSync('register', {
            deviceId,
            deviceName: deviceName || (isMaster ? 'Master Admin Terminal' : detectDefaultDeviceName(deviceId)),
            stationProfile: isMaster ? 'BILLING_COUNTER' : 'GENERAL_STATION',
            status: 'AUTHORIZED',
            isMaster: Boolean(isMaster),
            lastSeenAt: new Date().toISOString()
        });
    } catch (e) {
        console.warn('[DeviceRegistry] Passive cloud device sync notice:', e.message);
    }
}
window.registerDeviceToCloud = registerDeviceToCloud;

function setMasterTerminal(isMaster = true) {
    localStorage.setItem('billnaw_is_master', isMaster ? 'true' : 'false');
    if (isMaster) {
        localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
        localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
        setStationProfile('BILLING_COUNTER');
        if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
        const devId = (typeof getOrCreateDeviceId === 'function') ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
        if (devId) {
            registerMasterDeviceToCloud(devId);
        }
    }
}
window.setMasterTerminal = setMasterTerminal;

async function promptAdminAuthorizeTerminal() {
    const pin = prompt("Enter 4-Digit Admin PIN to authorize this terminal:");
    if (!pin) return;
    const cleanPin = pin.trim();
    let isMatch = (typeof verifyAdminPin === 'function')
        ? await verifyAdminPin(cleanPin)
        : Boolean(shopProfile?.adminPinHash && typeof hashString === 'function' && hashString(cleanPin) === shopProfile.adminPinHash);

    if (!isMatch && Array.isArray(staffList)) {
        for (const s of staffList) {
            if (s && (s.role === 'Admin' || s.role === 'Owner' || s.role === 'SuperAdmin')) {
                if (typeof verifyStaffPin === 'function') {
                    if (await verifyStaffPin(s, cleanPin)) {
                        isMatch = true;
                        break;
                    }
                } else if (s.pin && String(s.pin).trim() === cleanPin) {
                    isMatch = true;
                    break;
                }
            }
        }
    }

    let adminPinSetupRequired = false;
    if (!isMatch && (typeof navigator === 'undefined' || navigator.onLine !== false) && typeof fetch === 'function') {
        try {
            const { storeCode, isDemo, headers } = _resolveBackendSyncContext();
            if (storeCode && !isDemo) {
                const res = await fetch('/api/auth/staff-token', {
                    method: 'POST',
                    headers,
                    body: JSON.stringify({ storeCode, pin: cleanPin })
                });
                const data = (res && typeof res.json === 'function') ? await res.json().catch(() => null) : null;
                if (res && res.ok && data && data.success && data.staffToken) {
                    const matchedRole = String(data.staff?.role || '').trim().toLowerCase();
                    if (matchedRole === 'admin' || matchedRole === 'owner' || matchedRole === 'superadmin') {
                        isMatch = true;
                    }
                } else if (data && data.adminPinSetupRequired) {
                    adminPinSetupRequired = true;
                }
            }
        } catch (_) {}
    }

    if (isMatch) {
        const storedProfile = localStorage.getItem('billnaw_station_profile') || 'BILLING_COUNTER';
        const assignedProfile = (typeof STATION_PROFILES !== 'undefined' && STATION_PROFILES[storedProfile]) ? storedProfile : 'BILLING_COUNTER';
        localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
        localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
        localStorage.setItem('billnaw_station_profile', assignedProfile);
        if (localStorage.getItem('billnaw_is_master') !== 'true') {
            localStorage.setItem('billnaw_is_master', 'false');
        }
        if (typeof hideDevicePairingOverlay === 'function') hideDevicePairingOverlay();
        if (typeof applyStationProfileRestrictions === 'function') applyStationProfileRestrictions();
        const targetView = (typeof resolveInitialViewForStation === 'function')
            ? resolveInitialViewForStation(assignedProfile)
            : 'pos';
        if (typeof switchView === 'function') switchView(targetView);
        if (typeof showToast === 'function') showToast(`Terminal authorized as ${assignedProfile}!`, 'success');
        if (typeof initStoreCloudSync === 'function') initStoreCloudSync();
    } else if (adminPinSetupRequired) {
        if (typeof showToast === 'function') showToast('Admin PIN not configured yet. Please set an Admin PIN via Settings or Forgot PIN OTP.', 'warning');
    } else {
        if (typeof showToast === 'function') showToast('Incorrect Admin PIN.', 'error');
    }
}
window.promptAdminAuthorizeTerminal = promptAdminAuthorizeTerminal;

function getDeviceStatus() {
    if (isMasterTerminal()) return 'AUTHORIZED';
    return localStorage.getItem('billnaw_device_status') || 'PENDING';
}
window.getDeviceStatus = getDeviceStatus;

const DEVICE_AUTH_TTL_MS = 10 * 24 * 60 * 60 * 1000; // 864,000,000 ms (10 days)
window.DEVICE_AUTH_TTL_MS = DEVICE_AUTH_TTL_MS;

function isDeviceAuthValid(customTimestamp) {
    if (customTimestamp) {
        const t = parseInt(customTimestamp, 10);
        return !isNaN(t) && (Date.now() - t) >= 0 && (Date.now() - t) < DEVICE_AUTH_TTL_MS;
    }
    const authStatus = localStorage.getItem('billnaw_device_status');
    if (authStatus !== 'AUTHORIZED') return false;
    const authTimestampStr = localStorage.getItem('billnaw_device_auth_timestamp');
    if (!authTimestampStr) {
        if (localStorage.getItem('billnaw_is_master') === 'true') {
            try { localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString()); } catch (e) {}
            return true;
        }
        return false;
    }
    const authTime = parseInt(authTimestampStr, 10);
    if (isNaN(authTime)) return false;
    return (Date.now() - authTime) >= 0 && (Date.now() - authTime) < DEVICE_AUTH_TTL_MS;
}
window.isDeviceAuthValid = isDeviceAuthValid;

function checkDeviceAuthExpiration() {
    const authStatus = localStorage.getItem('billnaw_device_status');
    const isMaster = localStorage.getItem('billnaw_is_master') === 'true';
    if (authStatus === 'AUTHORIZED') {
        const authTimestampStr = localStorage.getItem('billnaw_device_auth_timestamp');
        if (!authTimestampStr) {
            try { localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString()); } catch (e) {}
            return false;
        }
        const authTime = parseInt(authTimestampStr, 10);
        const isExpired = isNaN(authTime) || (Date.now() - authTime) >= DEVICE_AUTH_TTL_MS;
        if (isExpired) {
            if (isMaster) {
                if (typeof lockTerminal === 'function') {
                    lockTerminal(true);
                }
            } else {
                localStorage.removeItem('billnaw_device_status');
                localStorage.removeItem('billnaw_device_auth_timestamp');
                if (typeof initDevicePairingFlow === 'function') {
                    initDevicePairingFlow();
                } else if (typeof showDevicePairingOverlay === 'function') {
                    showDevicePairingOverlay();
                }
            }
            return true;
        }
    }
    return false;
}
window.checkDeviceAuthExpiration = checkDeviceAuthExpiration;

function canAccessStoreData() {
    if (typeof isStoreAuthenticated === 'function' && !isStoreAuthenticated()) return false;
    if (isMasterTerminal()) return true;
    if (checkDeviceAuthExpiration()) return false;
    const status = localStorage.getItem('billnaw_device_status');
    if (status === 'REVOKED') return false;
    if (status === 'PENDING') return false;
    if (window.currentDeviceRecord) {
        return window.currentDeviceRecord.status === 'AUTHORIZED';
    }
    return status === 'AUTHORIZED';
}
window.canAccessStoreData = canAccessStoreData;

const STATION_PROFILES = {
    BILLING_COUNTER: 'BILLING_COUNTER',
    KDS: 'KDS',
    WAITER_MOBILE: 'WAITER_MOBILE',
    GENERAL_STATION: 'GENERAL_STATION'
};
window.STATION_PROFILES = STATION_PROFILES;

function getStationProfile() {
    if (window.currentDeviceRecord && window.currentDeviceRecord.stationProfile) {
        return window.currentDeviceRecord.stationProfile;
    }
    const stored = localStorage.getItem('billnaw_station_profile');
    if (stored && Object.values(STATION_PROFILES).includes(stored)) {
        return stored;
    }
    return isMasterTerminal() ? STATION_PROFILES.BILLING_COUNTER : STATION_PROFILES.GENERAL_STATION;
}
window.getStationProfile = getStationProfile;

function setStationProfile(profile) {
    const safe = Object.values(STATION_PROFILES).includes(profile) ? profile : STATION_PROFILES.GENERAL_STATION;
    localStorage.setItem('billnaw_station_profile', safe);
    if (window.currentDeviceRecord) {
        window.currentDeviceRecord.stationProfile = safe;
    }
    applyStationProfileRestrictions();
    return safe;
}
window.setStationProfile = setStationProfile;

function resolveInitialViewForStation(stationProfile, staffRole = null) {
    const profile = stationProfile || (typeof getStationProfile === 'function' ? getStationProfile() : (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_station_profile') : null));
    const activeStaff = (typeof window !== 'undefined' && window.currentStaff) ? window.currentStaff : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const effectiveRole = staffRole || (activeStaff ? activeStaff.role : null);
    const normRole = effectiveRole ? (typeof normalizeRole === 'function' ? normalizeRole(effectiveRole) : effectiveRole) : null;

    // 🔒 SUPERVISOR OVERRIDE: Admin and Manager must NEVER be trapped into KDS
    if (normRole === 'Admin' || normRole === 'Manager') {
        return 'pos';
    }

    if (profile === STATION_PROFILES.KDS || normRole === 'Kitchen Chef' || normRole === 'Chef') {
        return 'kds';
    }
    if (profile === STATION_PROFILES.WAITER_MOBILE || normRole === 'Floor Server' || normRole === 'Server') {
        return 'tables';
    }
    if (profile === STATION_PROFILES.GENERAL_STATION || profile === STATION_PROFILES.BILLING_COUNTER) {
        return 'pos';
    }
    return 'pos';
}
window.resolveInitialViewForStation = resolveInitialViewForStation;

function switchView(viewId) {
    const clean = String(viewId || 'pos').replace(/^#/, '');
    if (typeof switchTab === 'function') {
        return switchTab(clean);
    }
}
window.switchView = switchView;

const handleReadyForBilling = () => {
    const curT = (typeof activeTable !== 'undefined') ? activeTable : 1;
    const tInfo = (typeof tablesInfo !== 'undefined') ? tablesInfo[curT] : null;
    if (!tInfo || !tInfo.items || tInfo.items.length === 0) {
        if (typeof showToast === 'function') showToast(`Table ${curT} has no active items to bill!`, 'warning');
        return;
    }
    const staffName = (typeof currentStaff !== 'undefined' && currentStaff?.name) ? currentStaff.name : 'Floor Server';
    const nowReadyTs = Date.now();
    if (typeof tablesInfo !== 'undefined' && tablesInfo[curT]) {
        tablesInfo[curT].status = 'ready_for_billing';
        tablesInfo[curT].readyForBillingTime = nowReadyTs;
        tablesInfo[curT].readyForBillingBy = staffName;
        tablesInfo[curT].updatedAt = nowReadyTs;
    }
    if (typeof persistTables === 'function') persistTables({ skipSync: true });
    if (typeof syncTableUI === 'function') syncTableUI();

    const tableName = (typeof getTableName === 'function') ? getTableName(curT) : `Table ${curT}`;
    if (typeof broadcastMeshEvent === 'function') {
        broadcastMeshEvent({
            type: 'READY_FOR_BILLING',
            tableNumber: curT,
            tableName: tableName,
            staffName: staffName,
            timestamp: nowReadyTs
        });
    }
    const deltaTbl = (typeof tablesInfo !== 'undefined' && tablesInfo[curT]) ? { [String(curT)]: tablesInfo[curT] } : tablesInfo;
    const isOnlineNow = (typeof navigator === 'undefined') || navigator.onLine !== false;
    if (typeof dispatchBackendStoreSync === 'function') {
        dispatchBackendStoreSync({ tables: deltaTbl }, true).then((ok) => {
            if (typeof showToast === 'function') {
                showToast(ok
                    ? `🔔 ${tableName} marked Ready for Billing! Cashier notified.`
                    : `🔔 ${tableName} Ready for Billing saved locally — will sync when online.`, 'info');
            }
        }).catch(() => {});
    } else {
        if (typeof persistAllToFirestore === 'function') persistAllToFirestore();
        if (typeof showToast === 'function') {
            showToast(isOnlineNow
                ? `🔔 ${tableName} marked Ready for Billing! Cashier notified.`
                : `🔔 ${tableName} Ready for Billing saved locally.`, 'info');
        }
    }
}
window.handleReadyForBilling = handleReadyForBilling;

function applyStationProfileRestrictions() {
    const profile = typeof getStationProfile === 'function' ? getStationProfile() : (localStorage.getItem('billnaw_station_profile') || 'BILLING_COUNTER');
    const navPos = document.getElementById('nav-pos');
    const navKds = document.getElementById('nav-kds');
    const navTables = document.getElementById('nav-tables');
    const navMenu = document.getElementById('nav-menu');
    const navReports = document.getElementById('nav-dashboard');
    const navInventory = document.getElementById('nav-inventory');
    const navKhata = document.getElementById('nav-khata');
    const navMore = document.getElementById('nav-more');

    const checkoutBtn = document.getElementById('checkoutBtn');
    const cartDiscountWrap = document.getElementById('cartDiscountWrap') || document.querySelector('.cart-discount-row');

    const activeStaff = (typeof window !== 'undefined' && window.currentStaff) ? window.currentStaff : (typeof currentStaff !== 'undefined' ? currentStaff : null);
    const normRole = activeStaff && activeStaff.role ? (typeof normalizeRole === 'function' ? normalizeRole(activeStaff.role) : activeStaff.role) : null;
    const isSupervisor = (normRole === 'Admin' || normRole === 'Manager');
    // Role-first RBAC: active staff role ALWAYS takes precedence over stale device stationProfile tags (e.g. WAITER_MOBILE never traps Cashier/Admin!)
    const effectiveIsChef = normRole ? (normRole === 'Kitchen Chef' || normRole === 'Chef') : (profile === STATION_PROFILES.KDS);
    const effectiveIsFloorServer = normRole ? (normRole === 'Floor Server' || normRole === 'Server' || normRole === 'Waiter') : (profile === STATION_PROFILES.WAITER_MOBILE);

    const _syncTableBarAfterRole = (asFloorServer = false) => {
        try {
            const tofbBtn = document.getElementById('tofbCheckoutBtn');
            if (tofbBtn) {
                if (asFloorServer) {
                    tofbBtn.innerHTML = '<span>Ready for Billing</span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>';
                    tofbBtn.title = 'Mark Table Ready for Billing & Notify Cashier';
                    tofbBtn.onclick = () => {
                        if (typeof handleReadyForBilling === 'function') handleReadyForBilling();
                    };
                } else {
                    tofbBtn.innerHTML = '<span>CHECKOUT</span><svg width="14" height="14" viewBox="0 0 24 24"><use href="#icon-arrow-right"></use></svg>';
                    tofbBtn.title = 'Proceed to Checkout & Settle';
                    tofbBtn.onclick = () => {
                        if (typeof checkoutFromTableView === 'function') checkoutFromTableView();
                    };
                }
            }
            if (typeof updateTableOrderFloatingBar === 'function') {
                const bar = document.getElementById('tableOrderFloatingBar');
                if (bar && bar.style.display && bar.style.display !== 'none') {
                    updateTableOrderFloatingBar();
                }
            }
        } catch (_) {}
    };

    // Admin & Supervisor Unrestricted Access: Full POS, KDS, Menu, Reports, Inventory & Settings
    if (isSupervisor) {
        if (navPos) navPos.style.display = 'flex';
        if (navTables) navTables.style.display = 'flex';
        if (navMenu) navMenu.style.display = 'flex';
        if (navReports) navReports.style.display = 'flex';
        if (navMore) navMore.style.display = 'flex';
        if (navKds) navKds.style.display = 'none';
        if (navInventory) navInventory.style.display = 'none'; // Primary 5-Tab Bar: accessible in More Hub
        if (navKhata) navKhata.style.display = 'none'; // Accessible in More Hub & slide menu
        if (checkoutBtn) checkoutBtn.style.display = '';
        if (cartDiscountWrap) cartDiscountWrap.style.display = '';

        const dBtn = document.getElementById('desktopCheckoutBtn');
        if (dBtn) {
            dBtn.innerHTML = '<span>CHECKOUT</span><span id="desktopCheckoutBtnSub" style="display: inline-flex; align-items: center;"><svg width="14" height="14" viewBox="0 0 24 24"><use href="#icon-arrow-right"></use></svg></span>';
            dBtn.onclick = () => { if (typeof openCheckoutModal === 'function') openCheckoutModal(); };
        }
        const mBtn = document.querySelector('#floatingCart .sc-right') || document.querySelector('.sc-right');
        if (mBtn) {
            mBtn.innerHTML = '<span>CHECKOUT</span><svg width="14" height="14" viewBox="0 0 24 24"><use href="#icon-arrow-right"></use></svg>';
            mBtn.onclick = () => { if (typeof openCheckoutModal === 'function') openCheckoutModal(); };
        }
        _syncTableBarAfterRole(false);
        if (typeof enforcePermissions === 'function') enforcePermissions();
        return;
    }

    if (effectiveIsChef) {
        if (navPos) navPos.style.display = 'none';
        if (navTables) navTables.style.display = 'none';
        if (navMenu) navMenu.style.display = 'none';
        if (navReports) navReports.style.display = 'none';
        if (navInventory) navInventory.style.display = 'none';
        if (navKhata) navKhata.style.display = 'none';
        // Kitchen Chef keeps More Hub access so they can reach Settings (Printer, Updates & Staff Logout)
        if (navMore) navMore.style.display = 'flex';
        if (navKds) {
            navKds.style.display = 'flex';
            navKds.classList.add('active');
        }
        if (checkoutBtn) checkoutBtn.style.display = 'none';
        if (typeof enforcePermissions === 'function') enforcePermissions();
    } else if (effectiveIsFloorServer) {
        if (navPos) navPos.style.display = 'flex';
        if (navTables) navTables.style.display = 'flex'; // Dedicated Table Floor View accessible to waitstaff
        if (navMenu) navMenu.style.display = 'flex'; // Accessible to Floor Server via 4-Digit Admin PIN
        if (navKds) navKds.style.display = 'none';
        if (navReports) navReports.style.display = 'none';
        if (navInventory) navInventory.style.display = 'none';
        if (navKhata) navKhata.style.display = 'none';
        if (navMore) navMore.style.display = 'flex';
        if (cartDiscountWrap) cartDiscountWrap.style.display = 'none';
        
        // Floor Server: strict boundary — Print/Send KOT & Ready for Billing ONLY (never direct Checkout even if BLE printer paired)
        const handleReadyForBilling = window.handleReadyForBilling;

        const dBtn = document.getElementById('desktopCheckoutBtn');
        if (dBtn) {
            dBtn.innerHTML = '<span>Ready for Billing - Notify Cashier</span>';
            dBtn.onclick = handleReadyForBilling;
        }

        const mBtn = document.querySelector('#floatingCart .sc-right') || document.querySelector('.sc-right');
        if (mBtn) {
            mBtn.innerHTML = '<span>Ready for Billing</span><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M18 8A6 6 0 0 0 6 8c0 7-3 9-3 9h18s-3-2-3-9"></path><path d="M13.73 21a2 2 0 0 1-3.46 0"></path></svg>';
            mBtn.onclick = handleReadyForBilling;
        }
        _syncTableBarAfterRole(true);
        if (typeof enforcePermissions === 'function') enforcePermissions();
    } else {
        // Cashier Profile: Full CHECKOUT on desktop, mobile cart & Tables floating bar (never overridden by WAITER_MOBILE device tag)
        if (navPos) navPos.style.display = 'flex';
        if (navKds) navKds.style.display = 'none';
        if (navTables) navTables.style.display = 'flex';
        if (navMenu) navMenu.style.display = 'flex';
        if (navReports) navReports.style.display = 'flex';
        if (navInventory) navInventory.style.display = 'none'; // Primary 5-Tab Bar: accessible in More Hub
        if (navKhata) navKhata.style.display = 'none'; // Accessible in More Hub & slide menu
        if (navMore) navMore.style.display = 'flex';
        if (checkoutBtn) checkoutBtn.style.display = '';
        if (cartDiscountWrap) cartDiscountWrap.style.display = '';

        const dBtn = document.getElementById('desktopCheckoutBtn');
        if (dBtn) {
            dBtn.innerHTML = '<span>CHECKOUT</span><span id="desktopCheckoutBtnSub" style="display: inline-flex; align-items: center;"><svg width="14" height="14" viewBox="0 0 24 24"><use href="#icon-arrow-right"></use></svg></span>';
            dBtn.onclick = () => { if (typeof openCheckoutModal === 'function') openCheckoutModal(); };
        }
        const mBtn = document.querySelector('#floatingCart .sc-right') || document.querySelector('.sc-right');
        if (mBtn) {
            mBtn.innerHTML = '<span>CHECKOUT</span><svg width="14" height="14" viewBox="0 0 24 24"><use href="#icon-arrow-right"></use></svg>';
            mBtn.onclick = () => { if (typeof openCheckoutModal === 'function') openCheckoutModal(); };
        }
        _syncTableBarAfterRole(false);
        if (typeof enforcePermissions === 'function') enforcePermissions();
    }
}
window.applyStationProfileRestrictions = applyStationProfileRestrictions;

// ============================================================================
// 5. REAL-TIME BACKGROUND REFRESH & 30-SECOND HEALTH CHECK (Interval + Visibility)
// ============================================================================

let _bgSyncTimer = null;
let _isBgSyncRunning = false;
let _bgSyncActive = false;
let _bgSyncGen = 0;
let _bgSyncListenersAttached = false;
let _lastBgHealthCheckAt = 0;
const _lastCloudStoreUpdatedAtByStore = Object.create(null);

function resetCloudSyncSinceCache(storeCode = null) {
    if (storeCode) {
        delete _lastCloudStoreUpdatedAtByStore[String(storeCode).trim().toUpperCase()];
    } else {
        for (const k of Object.keys(_lastCloudStoreUpdatedAtByStore)) {
            delete _lastCloudStoreUpdatedAtByStore[k];
        }
    }
    _lastBgHealthCheckAt = 0;
}
window.resetCloudSyncSinceCache = resetCloudSyncSinceCache;

let _bgSyncStartedAt = 0;
let _bgHealthCheckBackoffUntil = 0;
let _bgHealthCheckBackoffCount = 0;

function _areStationRealtimeListenersHealthy() {
    const st = (typeof currentStaff !== 'undefined' && currentStaff) ? currentStaff : (typeof window !== 'undefined' ? window.currentStaff : null);
    const r = st && st.role ? String(st.role) : '';
    const norm = (typeof normalizeRole === 'function' ? normalizeRole(r) : r);
    if (norm === 'Kitchen Chef' || norm === 'Chef') {
        return typeof firestoreKotsUnsubscribe === 'function' && typeof firestoreLiveMetaUnsubscribe === 'function';
    }
    const isBilling = (typeof isMasterTerminal === 'function' && isMasterTerminal()) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_is_master') === 'true') ||
        norm === 'Admin' || norm === 'Manager' || norm === 'Owner' || norm === 'Cashier';
    if (isBilling) {
        return typeof firestoreTablesUnsubscribe === 'function' &&
            typeof firestoreInventoryStockUnsubscribe === 'function' &&
            typeof firestoreKotsUnsubscribe === 'function' &&
            typeof firestoreLiveMetaUnsubscribe === 'function' &&
            typeof firestoreInvoicesUnsubscribe === 'function';
    }
    return typeof firestoreTablesUnsubscribe === 'function' &&
        typeof firestoreInventoryStockUnsubscribe === 'function' &&
        typeof firestoreLiveMetaUnsubscribe === 'function';
}

async function runBackgroundHealthCheck(silent = true, options = {}) {
    if ((!options || !options.forceFull) && _bgHealthCheckBackoffUntil && Date.now() < _bgHealthCheckBackoffUntil) {
        return;
    }
    if (_isBgSyncRunning) {
        // Self-heal orphaned background sync lock on stalled mobile/WhatsApp sockets
        if (_bgSyncStartedAt && (Date.now() - _bgSyncStartedAt) > 15000) {
            _isBgSyncRunning = false;
        } else {
            return;
        }
    }
    _isBgSyncRunning = true;
    _bgSyncStartedAt = Date.now();
    try {
        const storeCode = (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) || (window.shopProfile && window.shopProfile.id);
        if (!storeCode) return;
        const normStoreKey = String(storeCode).trim().toUpperCase();

        // Flush any offline queued changes first before pulling remote changes
        if (typeof flushOfflineSyncQueue === 'function') {
            try { await flushOfflineSyncQueue(); } catch(e) {}
        }

        // Skip redundant root getDoc / REST pull when Firestore realtime listeners for this station are healthy
        // (unless server is actively in Firestore 429 quotaFallback mode, where REST serves fresher Blobs state!)
        const isQuotaFallbackActive = Boolean(typeof window !== 'undefined' && window._cloudQuotaFallbackActive === true);
        const hasHealthyRealtimeListeners = Boolean(
            !isQuotaFallbackActive &&
            (!options || (!options.forceFull && !options.bypassRealtimeSkip)) &&
            (typeof firestoreUnsubscribe === 'function' || _areStationRealtimeListenersHealthy()) &&
            (typeof _hasPendingOfflineQueueForBgSync !== 'function' || !_hasPendingOfflineQueueForBgSync()) &&
            window.firestoreDB && window.auth && window.auth.currentUser
        );
        if (hasHealthyRealtimeListeners) {
            const nowBgMs = Date.now();
            _lastBgHealthCheckAt = nowBgMs;
            // Lightweight 10-minute subscription backstop (served from backend memory cache) in case a live_meta.subVersion bump ever failed transiently
            if (typeof checkSubscriptionStatusNow === 'function' && (nowBgMs - (window._lastSubBackstopCheckAt || 0)) >= 600000) {
                window._lastSubBackstopCheckAt = nowBgMs;
                checkSubscriptionStatusNow().catch(() => {});
            }
            return;
        }

        let data = null;
        const activeToken = (typeof localStorage !== 'undefined' ? (localStorage.getItem('billnaw_auth_token') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_auth_token') : null)) : '') || '';
        const reqHeaders = { 'Content-Type': 'application/json' };
        if (activeToken) reqHeaders['Authorization'] = 'Bearer ' + activeToken;
        if (storeCode) reqHeaders['x-store-code'] = storeCode;

        const preferRest = Boolean(options && options.preferRest === true);
        if (!preferRest && !isQuotaFallbackActive && window.firestoreDB && window.firestoreDoc && window.firestoreGetDoc && window.auth && window.auth.currentUser) {
            try {
                const collectionName = (typeof getStoreCollectionName === 'function') ? getStoreCollectionName(storeCode) : 'shops';
                const docRef = window.firestoreDoc(window.firestoreDB, collectionName, storeCode);
                const snap = await window.firestoreGetDoc(docRef);
                if (snap && snap.exists()) {
                    const snapData = snap.data();
                    const fromCache = Boolean(snap.metadata && snap.metadata.fromCache);
                    const localMenuVer = Number(localStorage.getItem('billnaw_menu_version') || (shopProfile && shopProfile.menuVersion) || 0);
                    const snapMenuVer = Number(snapData?.menuVersion || 0);
                    // If snap came from local cache and doesn't reflect a newer version,
                    // do not consider it fresh server truth; allow fallback fetch to /api/sync/store-data
                    if (!fromCache || snapMenuVer > localMenuVer) {
                        data = snapData;
                    }
                }
            } catch (sdkErr) {
                // Client SDK unauthenticated / permission error -> fall through to REST
            }
        }

        if (!data) {
            let syncTimeoutId = null;
            try {
                const knownUpdatedAt = (!options || (!options.forceFull && !options.bypassRealtimeSkip)) ? _lastCloudStoreUpdatedAtByStore[normStoreKey] : null;
                let syncUrl = '/api/sync/store-data?storeCode=' + encodeURIComponent(storeCode);
                if (options && options.forceFull) {
                    syncUrl += '&force=1';
                } else if (knownUpdatedAt) {
                    syncUrl += '&since=' + encodeURIComponent(knownUpdatedAt);
                }
                const metaVerNum = Number(options && options.metaVersion || 0);
                if (Number.isFinite(metaVerNum) && metaVerNum > 0) {
                    syncUrl += '&metaVersion=' + encodeURIComponent(String(Math.floor(metaVerNum)));
                }
                if (options && options.hydrateInvoices === true) {
                    syncUrl += '&hydrateInvoices=1';
                }
                const controller = (typeof AbortController !== 'undefined') ? new AbortController() : null;
                if (controller) {
                    syncTimeoutId = setTimeout(() => { try { controller.abort(); } catch (_) {} }, 10000);
                }
                const fetchOpts = { headers: reqHeaders };
                if (controller) fetchOpts.signal = controller.signal;
                const res = await fetch(syncUrl, fetchOpts);
                if (res && res.status === 429) {
                    _bgHealthCheckBackoffCount = Math.min(4, _bgHealthCheckBackoffCount + 1);
                    const retryAfterHdr = res.headers ? Number(res.headers.get('retry-after') || 0) : 0;
                    const backoffMs = retryAfterHdr > 0
                        ? Math.min(180000, retryAfterHdr * 1000)
                        : Math.min(120000, 15000 * Math.pow(2, _bgHealthCheckBackoffCount - 1));
                    _bgHealthCheckBackoffUntil = Date.now() + backoffMs;
                    console.warn(`[SYNC] Backoff applied after HTTP 429 (${backoffMs}ms)`);
                    return;
                }
                if (res && res.ok) {
                    _bgHealthCheckBackoffCount = 0;
                    _bgHealthCheckBackoffUntil = 0;
                    data = await res.json();
                    if (typeof window !== 'undefined' && data && typeof data._quotaFallbackActive === 'boolean') {
                        window._cloudQuotaFallbackActive = data._quotaFallbackActive;
                    }
                }
            } catch (restErr) {
            } finally {
                if (syncTimeoutId) clearTimeout(syncTimeoutId);
            }
        }

        _lastBgHealthCheckAt = Date.now();
        // Verify active tenant did not switch while fetch was in flight before recording ?since= cache
        const activeAfterFetch = String(
            (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
            (window.shopProfile && window.shopProfile.id) || ''
        ).trim().toUpperCase();
        if (!activeAfterFetch || activeAfterFetch !== normStoreKey) {
            return;
        }
        if (data && data.notModified === true) {
            if (data.updatedAt) _lastCloudStoreUpdatedAtByStore[normStoreKey] = data.updatedAt;
            lastCloudSyncTime = Date.now();
            return;
        }

        if (data && data.updatedAt) {
            _lastCloudStoreUpdatedAtByStore[normStoreKey] = data.updatedAt;
        }

        if (data && typeof handleRemoteFirestoreUpdate === 'function') {
            handleRemoteFirestoreUpdate(data);
            if (!silent) console.info("[BackgroundSync] Store data silently reconciled from cloud.");
        }
    } catch (err) {
        if (!silent) console.warn("[BackgroundSync] Health check defer:", err.message);
    } finally {
        _isBgSyncRunning = false;
        _bgSyncStartedAt = 0;
        if (typeof _pendingLiveMetaRefreshOpts !== 'undefined' && _pendingLiveMetaRefreshOpts) {
            const nextOpts = _pendingLiveMetaRefreshOpts;
            _pendingLiveMetaRefreshOpts = null;
            setTimeout(() => {
                if (typeof runBackgroundHealthCheck === 'function') {
                    runBackgroundHealthCheck(true, nextOpts);
                }
            }, 50);
        }
    }
}

const SYNC_ACTIVE_INTERVAL = 8000;  // 8s responsive active-tab sync (backed by ?since= 0-read cache hits when unchanged)
const SYNC_REALTIME_FALLBACK_INTERVAL = 60000; // 60s low-network heartbeat when Firestore realtime listeners are streaming

function _hasPendingOfflineQueueForBgSync() {
    try {
        const activeSc = String(
            (typeof getActiveStoreIdentifier === 'function' ? getActiveStoreIdentifier() : null) ||
            (typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_store_code') : '') ||
            ''
        ).trim().toUpperCase();
        const q = (typeof readOfflineSyncQueueMap === 'function') ? readOfflineSyncQueueMap() : null;
        if (q && typeof q === 'object') {
            const activeStaffObj = (typeof window !== 'undefined' && window.currentStaff) || (typeof currentStaff !== 'undefined' ? currentStaff : null);
            const rawRole = (activeStaffObj && activeStaffObj.role) ? String(activeStaffObj.role).trim().toLowerCase() : '';
            const normRole = (typeof _resolveEffectiveSyncRole === 'function') ? _resolveEffectiveSyncRole(rawRole) : rawRole;
            const isDefaultFallback = Boolean(typeof window !== 'undefined' && window._isDefaultBootStaffFallback === true);
            const isAdmin = !isDefaultFallback && (normRole === 'admin' || normRole === 'owner' || normRole === 'superadmin');
            const isMenuAllowed = !isDefaultFallback && (isAdmin || normRole === 'manager' || normRole === 'cashier' || (typeof window !== 'undefined' && Number(window._menuAdminPinAuthorizedUntil || 0) > Date.now()));
            const isCashierOrAbove = !isDefaultFallback && (isAdmin || normRole === 'manager' || normRole === 'cashier');
            const isManagerOrAbove = !isDefaultFallback && (isAdmin || normRole === 'manager');
            const isFloorAllowed = !isDefaultFallback && (isCashierOrAbove || normRole === 'floor server' || normRole === 'server' || normRole === 'waiter');

            for (const [bucketKey, bucket] of Object.entries(q)) {
                if (!bucket || typeof bucket !== 'object') continue;
                const bucketSc = String(bucket.storeCode || bucketKey || '').trim().toUpperCase();
                if (activeSc && bucketSc && bucketSc !== 'DEFAULT' && bucketSc !== activeSc) continue;
                const filtered = isAdmin ? { ...bucket } : stripRestrictedSyncPayloadKeys(bucket);
                if (!isFloorAllowed) delete filtered.tables;
                if (!isCashierOrAbove) {
                    delete filtered.history;
                    delete filtered.khata;
                    delete filtered.stockUpdates;
                    delete filtered.stockDeltas;
                    delete filtered.customers;
                }
                if (!isManagerOrAbove) {
                    delete filtered.expenses;
                    delete filtered.dailyReport;
                }
                if (isMenuAllowed && !isAdmin) {
                    ['menu', 'menuVersion', 'deletedMenuIds', 'deletedMenuNames', 'categories'].forEach(k => {
                        if (bucket[k] !== undefined) filtered[k] = bucket[k];
                    });
                }
                const hasFlushable = Object.keys(filtered).some(k => k !== 'storeCode' && k !== 'ownerEmail' && filtered[k] !== undefined);
                if (hasFlushable) return true;
            }
        }
        const _matchesActiveOrderStore = (o) => {
            if (!o || typeof o !== 'object') return false;
            const oSc = String(o._storeCode || o.storeCode || '').trim().toUpperCase();
            return !activeSc || !oSc || oSc === 'DEFAULT' || oSc === activeSc;
        };
        if (Array.isArray(_inMemoryUnsyncedOrders) && _inMemoryUnsyncedOrders.some(_matchesActiveOrderStore)) return true;
        if (typeof localStorage !== 'undefined') {
            const rawUnsynced = localStorage.getItem('billnaw_unsynced_orders');
            if (rawUnsynced) {
                const list = JSON.parse(rawUnsynced);
                if (Array.isArray(list) && list.some(_matchesActiveOrderStore)) return true;
            }
        }
        return false;
    } catch (_) {
        return false;
    }
}

function _getBackgroundSyncInterval() {
    if (typeof window !== 'undefined' && window._cloudQuotaFallbackActive === true) {
        return SYNC_ACTIVE_INTERVAL;
    }
    const hasRealtime = Boolean(
        (
            typeof firestoreInvoicesUnsubscribe === 'function' ||
            typeof firestoreTablesUnsubscribe === 'function' ||
            typeof firestoreKotsUnsubscribe === 'function' ||
            typeof firestoreLiveMetaUnsubscribe === 'function' ||
            typeof firestoreUnsubscribe === 'function'
        ) &&
        !_hasPendingOfflineQueueForBgSync()
    );
    return hasRealtime ? SYNC_REALTIME_FALLBACK_INTERVAL : SYNC_ACTIVE_INTERVAL;
}

// Module-scoped scheduler reads live _bgSyncGen so visibilitychange/focus listeners NEVER hold a stale generation closure after re-login!
function _scheduleNextBgSync() {
    if (!_bgSyncActive) return;
    if (_bgSyncTimer) {
        clearTimeout(_bgSyncTimer);
        _bgSyncTimer = null;
    }
    // Pause background polling completely while tab is hidden/minimized/overnight (eliminates idle egress)
    if (typeof document !== 'undefined' && document.hidden) return;
    const expectedGen = _bgSyncGen;
    _bgSyncTimer = setTimeout(async () => {
        if (!_bgSyncActive || expectedGen !== _bgSyncGen) return;
        if (typeof document !== 'undefined' && document.hidden) return;
        await runBackgroundHealthCheck(true);
        if (!_bgSyncActive || expectedGen !== _bgSyncGen) return;
        _scheduleNextBgSync();
    }, _getBackgroundSyncInterval());
}

let _resumeWakeTimer = null;
let _lastResumeWakeAt = 0;
let _wasDocumentHidden = false;
let _lastRecoveredWaShareAt = 0;
let _activeEpochWakePromise = null;
let _epochWakeClearTimer = null;

function recoverUiAfterExternalReturn(options = {}) {
    if (typeof window === 'undefined' || typeof document === 'undefined') return false;
    const now = Date.now();
    const force = Boolean(options && options.force);
    let cleaned = false;

    // 1. Always strip orphaned print body classes that hide overlays/UI on Android/iOS return
    try {
        if (document.body && document.body.classList) {
            if (document.body.classList.contains('printing-kot') || document.body.classList.contains('printing')) {
                document.body.classList.remove('printing-kot', 'printing');
                cleaned = true;
            }
        }
    } catch (_) {}

    // 2. Release focus if stuck on 0x0 #print-iframe or inside a hidden (display:none) modal overlay
    try {
        const ae = document.activeElement;
        if (ae) {
            const aeId = ae.id ? String(ae.id) : '';
            const parentOverlay = (typeof ae.closest === 'function') ? ae.closest('.modal-overlay') : null;
            const inHiddenOverlay = Boolean(parentOverlay && parentOverlay.style && parentOverlay.style.display === 'none');
            if (aeId === 'print-iframe' || inHiddenOverlay || (force && typeof ae.blur === 'function' && ae.tagName === 'INPUT' && aeId === 'waBillPhoneInput')) {
                if (typeof ae.blur === 'function') ae.blur();
                cleaned = true;
            }
        }
    } catch (_) {}

    // 3. Clear genuinely orphaned data-action-locked buttons (> 15s old via data-action-locked-at, or explicit force recovery)
    try {
        if (typeof document.querySelectorAll === 'function') {
            const lockedEls = document.querySelectorAll('[data-action-locked="true"]');
            lockedEls.forEach(el => {
                if (!el) return;
                const lockedAt = Number((el.getAttribute && el.getAttribute('data-action-locked-at')) || 0);
                if (force || (lockedAt > 0 && (now - lockedAt) > 15000)) {
                    if (typeof el.removeAttribute === 'function') {
                        el.removeAttribute('data-action-locked');
                        el.removeAttribute('data-action-locked-at');
                    }
                    if ('disabled' in el) el.disabled = false;
                    cleaned = true;
                }
            });
        }
    } catch (_) {}

    // 4. Heal orphaned checkout or KOT dispatch locks if stalled > 15s (e.g. interrupted by background/print switch)
    try {
        const startedAt = Number(window._checkoutStartedAt || 0);
        if (window._isCheckoutInFlight && (force || (startedAt > 0 && (now - startedAt) > 15000))) {
            window._isCheckoutInFlight = false;
            window._checkoutStartedAt = 0;
            if (typeof window._resetCheckoutPayButton === 'function') {
                window._resetCheckoutPayButton();
            }
            if (typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
                window.dispatchEvent(new CustomEvent('billnaw:checkout-settled'));
            }
            cleaned = true;
        }
        const kotStartedAt = Number(window._kotDispatchStartedAt || 0);
        if (window._isKotDispatchInFlight && (force || (kotStartedAt > 0 && (now - kotStartedAt) > 15000))) {
            window._isKotDispatchInFlight = false;
            window._kotDispatchStartedAt = 0;
            if (typeof window.dispatchEvent === 'function' && typeof CustomEvent !== 'undefined') {
                window.dispatchEvent(new CustomEvent('billnaw:kot-dispatched'));
            }
            cleaned = true;
        }
    } catch (_) {}

    // 5. Clear stuck body scroll lock when no visible modal overlay remains open
    try {
        if (document.body && document.body.style && document.body.style.overflow === 'hidden') {
            const overlays = typeof document.querySelectorAll === 'function' ? document.querySelectorAll('.modal-overlay') : [];
            const anyModalVisible = Array.from(overlays || []).some(m => m && m.style && m.style.display && m.style.display !== 'none');
            if (!anyModalVisible || force) {
                document.body.style.overflow = '';
                cleaned = true;
            }
        }
    } catch (_) {}

    return cleaned;
}
window.recoverUiAfterExternalReturn = recoverUiAfterExternalReturn;

function _scheduleLifecycleResumeRecovery(source = 'visibility') {
    if (typeof document !== 'undefined' && document.hidden) {
        _wasDocumentHidden = true;
        if (_bgSyncTimer) {
            clearTimeout(_bgSyncTimer);
            _bgSyncTimer = null;
        }
        return Promise.resolve({ migrated: false, preservedDraftTables: [] });
    }

    const now = Date.now();
    const waPendingAt = (typeof window !== 'undefined' && Number(window._waExternalSharePendingAt)) || 0;
    const isFreshUnrecoveredWaReturn = waPendingAt > _lastRecoveredWaShareAt && (now - waPendingAt) < 120000;
    const returnedFromExternal = _wasDocumentHidden || isFreshUnrecoveredWaReturn;
    if (returnedFromExternal) {
        if (isFreshUnrecoveredWaReturn) {
            _lastRecoveredWaShareAt = waPendingAt;
        }
        recoverUiAfterExternalReturn({ force: false });
        _wasDocumentHidden = false;
    }

    if (_resumeWakeTimer) {
        clearTimeout(_resumeWakeTimer);
    }
    _resumeWakeTimer = setTimeout(() => {
        _resumeWakeTimer = null;
        if (typeof document !== 'undefined' && document.hidden) return;
        const now = Date.now();
        if ((now - _lastResumeWakeAt) < 2000) return;
        _lastResumeWakeAt = now;

        if (_bgSyncActive) {
            if ((now - _lastBgHealthCheckAt) >= 15000) {
                runBackgroundHealthCheck(true);
            }
            _scheduleNextBgSync();
        }
    }, 150);

    // Coalesce burst visibilitychange + focus + pageshow epoch checks within 5ms
    // while immediately returning an awaitable Promise so callers/upgrades never wait 150ms.
    if (typeof checkAndApplySessionEpoch === 'function') {
        if (_activeEpochWakePromise) {
            return _activeEpochWakePromise;
        }
        if (_epochWakeClearTimer) {
            clearTimeout(_epochWakeClearTimer);
            _epochWakeClearTimer = null;
        }
        _activeEpochWakePromise = Promise.resolve()
            .then(() => checkAndApplySessionEpoch())
            .catch((err) => {
                console.warn(`[SessionEpoch] ${source} check failed:`, err);
                return { migrated: false, preservedDraftTables: [] };
            })
            .finally(() => {
                _epochWakeClearTimer = setTimeout(() => {
                    _activeEpochWakePromise = null;
                    _epochWakeClearTimer = null;
                }, 5);
            });
        return _activeEpochWakePromise;
    }
    return Promise.resolve({ migrated: false, preservedDraftTables: [] });
}

function startBackgroundSync() {
    _bgSyncActive = true;
    ++_bgSyncGen;
    if (_bgSyncTimer) {
        clearTimeout(_bgSyncTimer);
        _bgSyncTimer = null;
    }
    if (typeof document === 'undefined' || !document.hidden) {
        runBackgroundHealthCheck(true);
    }

    _scheduleNextBgSync();

    if (typeof document !== 'undefined' && !_bgSyncListenersAttached) {
        _bgSyncListenersAttached = true;
        document.addEventListener('visibilitychange', () => {
            _scheduleLifecycleResumeRecovery('visibilitychange');
        });
        if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
            window.addEventListener('focus', () => {
                _scheduleLifecycleResumeRecovery('focus');
            });
            window.addEventListener('pageshow', () => {
                _scheduleLifecycleResumeRecovery('pageshow');
            });
        }
    }
    console.info("[BackgroundSync] Cost-optimized responsive POS sync initialized (pauses when hidden).");
}

function stopBackgroundSync() {
    _bgSyncActive = false;
    _bgSyncGen++;
    if (_bgSyncTimer) {
        clearTimeout(_bgSyncTimer);
        _bgSyncTimer = null;
    }
}

window.runBackgroundHealthCheck = runBackgroundHealthCheck;
window.startBackgroundSync = startBackgroundSync;
window.stopBackgroundSync = stopBackgroundSync;

const TENANT_CACHE_LOCALSTORAGE_KEYS = [
    // R1.4 mandatory keys
    'billnaw_menu_version', 'billnaw_deleted_menu_ids', 'billnaw_deleted_menu_names',
    'billnaw_menu_customized', 'billnaw_offline_sync_queue', 'billnaw_pending_pos_deduct_queue', 'billnaw_pending_pos_adjust_delta_queue',
    // Tombstones & KOT/Menu/History/POS caches
    'billnaw_deleted_staff_ids', 'billnaw_active_kots', 'billnaw_last_kot_no', 'billnaw_last_bill_no',
    'billnaw_daily_summary_v1', 'billnaw_unsynced_orders',
    'billnaw_menu', 'billnaw_active_cart', 'billnaw_offline_orders',
    'billnaw_authorized_devices', 'billnaw_active_sessions', 'billnaw_active_staff',
    'billnaw_staff_token', 'billnaw_staff_access_cache',
    'billnaw_last_staff_id', 'billnaw_current_session_id', 'billnaw_terminal_locked',
    'billnaw_pin_verified_at', 'billnaw_session_revoked',
    'cafe_khata', 'billnaw_culinary_materials', 'billnaw_culinary_batches',
    'billnaw_culinary_recipes', 'billnaw_culinary_subs', 'culinary_inventory',
    'billnaw_station_profile', 'billnaw_station_name', 'billnaw_admin_pin_hash',
    'billnaw_admin_salted_pin_hash', 'billnaw_admin_pin_salt',
    'billnaw_store_staff', 'billnaw_shop_name', 'billnaw_store_profile',
    'billnaw_shop_phone', 'billnaw_shop_address', 'billnaw_shop_logo',
    'billnaw_shop_fssai', 'billnaw_shop_gstin', 'billnaw_shop_upi_id',
    'billnaw_shop_show_qr', 'billnaw_shop_qr_mode', 'billnaw_shop_email', 'billnaw_shop_owner',
    'billnaw_shop_code', 'billnaw_gst_mode', 'billnaw_default_gst_rate',
    'billnaw_table_count', 'billnaw_subscription_status', 'billnaw_subscription_record',
    'billnaw_voice_buffer', 'billnaw_voice_history', 'bongbhoj_voice_buffer',
    'pos_current_staff', 'pos_order_history', 'pos_failed_print_jobs',
    'billnaw_license_active', 'billnaw_license_key', 'billnaw_active_store_id',
    'storeCode', 'storeId'
];

const TENANT_AUTH_LOCALSTORAGE_KEYS = [
    'billnaw_auth_token', 'billnaw_shop_session', 'billnaw_auth_email',
    'billnaw_auth_phone', 'billnaw_auth_mode', 'billnaw_store_code',
    'billnaw_active_user', 'billnaw_owner_email', 'ownerEmail',
    'billnaw_last_device_email', 'billnaw_last_store_code',
    'billnaw_is_master', 'billnaw_device_status', 'billnaw_device_auth_timestamp',
    'billnaw_pairing_code', 'bongbhoj_client_id', 'cafeLicenseKey'
];

const TENANT_IDB_STORES = [
    'cafe_menu', 'cafe_categories', 'cafe_history', 'cafe_tables',
    'cafe_customers', 'cafe_expenses', 'cafe_staff', 'cafe_profile',
    'cafe_logo', 'cafe_khata', 'cafe_raw_materials', 'cafe_sub_recipes',
    'cafe_unsettled_orders', 'billnaw_devices', 'billnaw_sessions',
    'billnaw_offline_sync_queue_backup', 'billnaw_unsynced_orders_backup'
];

function clearAllTenantLocalData() {
    try {
        if (typeof detachFirestoreListener === 'function') {
            try { detachFirestoreListener(); } catch (e) {}
        }
        if (typeof stopBackgroundSync === 'function') {
            try { stopBackgroundSync(); } catch (e) {}
        }
        if (typeof resetCloudSyncSinceCache === 'function') {
            try { resetCloudSyncSinceCache(); } catch (e) {}
        }
        if (typeof resetOfflineQueueMemoryCaches === 'function') {
            try { resetOfflineQueueMemoryCaches(); } catch (e) {}
        }
        if (typeof window !== 'undefined' && typeof window.stopSessionHeartbeat === 'function') {
            try { window.stopSessionHeartbeat(); } catch (e) {}
        }
        if (typeof window !== 'undefined' && typeof window.stopStaffPresenceHeartbeat === 'function') {
            try { window.stopStaffPresenceHeartbeat(); } catch (e) {}
        }

        // Explicit removals preserved for static/runtime test contracts
        localStorage.removeItem('billnaw_auth_token');
        localStorage.removeItem('billnaw_active_staff');
        localStorage.removeItem('billnaw_last_staff_id');
        localStorage.removeItem('billnaw_current_session_id');
        localStorage.removeItem('billnaw_active_cart');
        localStorage.removeItem('billnaw_offline_orders');
        localStorage.removeItem('billnaw_authorized_devices');
        localStorage.removeItem('billnaw_active_sessions');
        localStorage.removeItem('billnaw_shop_session');
        localStorage.removeItem('billnaw_auth_email');
        localStorage.removeItem('billnaw_auth_phone');
        localStorage.removeItem('billnaw_store_code');
        localStorage.removeItem('billnaw_active_user');
        localStorage.removeItem('billnaw_terminal_locked');
        localStorage.removeItem('cafe_khata');
        localStorage.removeItem('billnaw_culinary_materials');
        localStorage.removeItem('billnaw_culinary_batches');
        localStorage.removeItem('billnaw_station_profile');
        localStorage.removeItem('billnaw_station_name');
        localStorage.removeItem('billnaw_admin_pin_hash');
        localStorage.removeItem('billnaw_admin_salted_pin_hash');
        localStorage.removeItem('billnaw_admin_pin_salt');
        localStorage.removeItem('billnaw_store_staff');
        localStorage.removeItem('billnaw_menu_version');
        localStorage.removeItem('billnaw_deleted_menu_ids');
        localStorage.removeItem('billnaw_deleted_menu_names');
        localStorage.removeItem('billnaw_menu_customized');
        localStorage.removeItem('billnaw_offline_sync_queue');
        localStorage.removeItem('billnaw_deleted_staff_ids');
        localStorage.removeItem('billnaw_active_kots');
        try { sessionStorage.removeItem('billnaw_admin_pin_auth_until'); } catch (e) {}
        if (typeof window !== 'undefined') window._menuAdminPinAuthorizedUntil = 0;

        TENANT_CACHE_LOCALSTORAGE_KEYS.forEach(k => { try { localStorage.removeItem(k); } catch (e) {} });
        TENANT_AUTH_LOCALSTORAGE_KEYS.forEach(k => { try { localStorage.removeItem(k); } catch (e) {} });
        try {
            const recipeFlagKeys = [];
            for (let i = 0; i < localStorage.length; i++) {
                const key = localStorage.key(i);
                if (key && (key.startsWith('billnaw_culinary_has_recipes_') || key.startsWith('billnaw_culinary_enabled_') || key.startsWith('billnaw_culinary_version_'))) recipeFlagKeys.push(key);
            }
            recipeFlagKeys.forEach(k => { try { localStorage.removeItem(k); } catch (_) {} });
        } catch (_) {}
        if (typeof window !== 'undefined' && window.culinaryInventory && typeof window.culinaryInventory.resetLocalState === 'function') {
            try { window.culinaryInventory.resetLocalState(); } catch (_) {}
        }

        resetBackendSyncQueues();
        _lastPersistedTableState = {};

        if (typeof shopProfile !== 'undefined') {
            shopProfile = { name: 'billnaw', address: '', phone: '', fssai: '', gstin: '', upiId: '', showQr: false, qrMode: 'dynamic', gstMode: 'inclusive', defaultGstRate: 5, tableCount: 10, startInvoiceNo: 1001 };
            if (typeof window !== 'undefined') window.shopProfile = shopProfile;
        }
        if (typeof menuItems !== 'undefined') menuItems = [];
        if (typeof window !== 'undefined') window.menuItems = [];
        if (typeof menuCategories !== 'undefined') menuCategories = ["All", "Snacks", "Beverages", "Main Course"];
        if (typeof window !== 'undefined') window.menuCategories = menuCategories;
        if (typeof orderHistory !== 'undefined') orderHistory = [];
        if (typeof window !== 'undefined') {
            window.orderHistory = [];
            if (typeof window.resetDailyReportSummaryCache === 'function') {
                try { window.resetDailyReportSummaryCache(); } catch (e) {}
            }
        }
        _offlineQueueRetryCount = 0;
        _offlineQueueBackoffMs = 0;
        _offlineQueueNextRetryAt = 0;
        if (typeof dailyExpenses !== 'undefined') dailyExpenses = [];
        if (typeof window !== 'undefined') window.dailyExpenses = [];
        if (typeof customersList !== 'undefined') customersList = [];
        if (typeof window !== 'undefined') window.customersList = [];
        if (typeof window !== 'undefined' && typeof window.resetKhataState === 'function') window.resetKhataState();
        else if (typeof window !== 'undefined') window.khataList = [];
        if (typeof staffList !== 'undefined') staffList = [];
        if (typeof window !== 'undefined') window.staffList = [];
        if (typeof currentCart !== 'undefined') currentCart = [];
        if (typeof tablesInfo !== 'undefined') tablesInfo = {};
        if (typeof window !== 'undefined') {
            window.tablesInfo = {};
            window.cart = [];
            window.currentStaff = null;
            window.currentRole = null;
            window.currentMenuVersion = 0;
            window.authorizedDevices = [];
            window.activeStaffSessions = [];
            window.currentDeviceRecord = null;
            window.currentSessionId = null;
            window.myClientID = null;
        }
        if (typeof myClientID !== 'undefined') myClientID = null;
        if (typeof window !== 'undefined' && typeof window.clearCart === 'function') window.clearCart();
        if (typeof _recentBillingAlerts !== 'undefined' && _recentBillingAlerts && typeof _recentBillingAlerts.clear === 'function') _recentBillingAlerts.clear();
        if (typeof _recentAddonAlerts !== 'undefined' && _recentAddonAlerts && typeof _recentAddonAlerts.clear === 'function') _recentAddonAlerts.clear();
        if (typeof sessionStorage !== 'undefined') sessionStorage.clear();

        if (typeof idb !== 'undefined' && idb.clear) {
            const stores = [...TENANT_IDB_STORES];
            stores.forEach(s => { try { idb.clear(s); } catch (e) {} });
            try {
                if (typeof idbMemoryStore === 'object' && idbMemoryStore) {
                    Object.keys(idbMemoryStore).forEach(k => {
                        if (k.startsWith('billnaw_device_') || k.startsWith('billnaw_session_')) {
                            delete idbMemoryStore[k];
                        }
                    });
                }
                if (idb.db && idb.db.objectStoreNames) {
                    ['orders', 'kot_records', 'menu_items'].forEach(storeName => {
                        if (idb.db.objectStoreNames.contains(storeName)) {
                            try {
                                const tx = idb.db.transaction(storeName, 'readwrite');
                                tx.objectStore(storeName).clear();
                            } catch (e) {}
                        }
                    });
                }
            } catch (e) {}
        }
    } catch (e) {}
}
window.clearAllTenantLocalData = clearAllTenantLocalData;

// ============================================================================
// 🔄 Session Epoch / Soft Upgrade Architecture (Milestone 1 - Approach A)
// ============================================================================
const APP_DATA_EPOCH = '2026_11_19_CLEAN_V1';
if (typeof window !== 'undefined') {
    window.APP_DATA_EPOCH = APP_DATA_EPOCH;
}

/**
 * Checks the local client epoch against APP_DATA_EPOCH.
 * When mismatched or forced:
 *   1. Snapshots and isolates any in-progress draft orders/bills actively being punched in memory or IDB.
 *   2. Purges stale tenant cache (corrupted cafe_staff IDB, billnaw_store_staff, orphaned sessions, etc.).
 *   3. Restores preserved draft orders into tablesInfo and persists to IDB cafe_tables.
 *   4. Prompts cashier/admin to cleanly authenticate (PIN entry or shop login).
 *   5. Records updated epoch in localStorage so subsequent loads are immediate.
 * 
 * @param {boolean} force - Force soft upgrade even if epoch matches.
 * @returns {Promise<{ migrated: boolean, preservedDraftTables: string[] }>}
 */
let _sessionEpochInFlight = null;

async function checkAndApplySessionEpoch(force = false) {
    if (typeof localStorage === 'undefined') {
        return { migrated: false, preservedDraftTables: [] };
    }

    const storedEpoch = localStorage.getItem('billnaw_data_epoch') || localStorage.getItem('billnaw_app_data_epoch');
    if (!force && storedEpoch === APP_DATA_EPOCH) {
        return { migrated: false, preservedDraftTables: [] };
    }

    if (_sessionEpochInFlight) {
        return _sessionEpochInFlight;
    }

    _sessionEpochInFlight = (async () => {
        try {
            return await _runSessionEpochMigration(force, storedEpoch);
        } finally {
            _sessionEpochInFlight = null;
        }
    })();
    return _sessionEpochInFlight;
}

async function _runSessionEpochMigration(force = false, storedEpoch = '') {

    console.info(`[SessionEpoch] Epoch mismatch or upgrade triggered: current="${storedEpoch || 'none'}" -> target="${APP_DATA_EPOCH}". Performing soft upgrade.`);

    // 1. Snapshot and isolate active draft order/bill actively being punched in memory or IDB
    const preservedDrafts = {};
    try {
        const memTables = (typeof window !== 'undefined' && window.tablesInfo && typeof window.tablesInfo === 'object')
            ? window.tablesInfo
            : ((typeof tablesInfo === 'object' && tablesInfo) ? tablesInfo : null);

        if (memTables) {
            for (const [tId, tData] of Object.entries(memTables)) {
                if (tData && Array.isArray(tData.items) && tData.items.length > 0) {
                    preservedDrafts[tId] = JSON.parse(JSON.stringify(tData));
                }
            }
        }

        // Also check IDB 'cafe_tables' if not already preserved in memory
        if (typeof idb !== 'undefined' && typeof idb.get === 'function') {
            try {
                const idbTables = await idb.get('cafe_tables');
                if (idbTables && typeof idbTables === 'object') {
                    for (const [tId, tData] of Object.entries(idbTables)) {
                        if (!preservedDrafts[tId] && tData && Array.isArray(tData.items) && tData.items.length > 0) {
                            preservedDrafts[tId] = JSON.parse(JSON.stringify(tData));
                        }
                    }
                }
            } catch (idbErr) {
                console.warn('[SessionEpoch] Error checking IDB cafe_tables for draft orders:', idbErr);
            }
        }

        // Check active cart / currentCart / billnaw_active_cart fallback
        const curTableNo = (typeof window !== 'undefined' && window.activeTable)
            ? window.activeTable
            : ((typeof activeTable !== 'undefined') ? activeTable : 1);
        const rawCart = localStorage.getItem('billnaw_active_cart');
        let activeCart = null;
        if (rawCart) {
            try { activeCart = JSON.parse(rawCart); } catch (_) {}
        }
        if (!activeCart) {
            if (typeof currentCart !== 'undefined' && Array.isArray(currentCart) && currentCart.length > 0) {
                activeCart = currentCart;
            } else if (typeof window !== 'undefined' && Array.isArray(window.cart) && window.cart.length > 0) {
                activeCart = window.cart;
            }
        }
        if (activeCart && Array.isArray(activeCart) && activeCart.length > 0) {
            if (!preservedDrafts[curTableNo] || !preservedDrafts[curTableNo].items || preservedDrafts[curTableNo].items.length === 0) {
                preservedDrafts[curTableNo] = {
                    items: JSON.parse(JSON.stringify(activeCart)),
                    status: 'occupied',
                    savedTime: Date.now(),
                    lastReminder: null
                };
            }
        }
    } catch (snapshotErr) {
        console.warn('[SessionEpoch] Draft snapshot error:', snapshotErr);
    }

    // 2. Purge stale tenant cache (corrupted cafe_staff, ghost table states, orphaned sessions)
    try {
        // Staff cache
        localStorage.removeItem('billnaw_store_staff');
        localStorage.removeItem('billnaw_active_staff');
        localStorage.removeItem('billnaw_staff_token');
        localStorage.removeItem('billnaw_last_staff_id');
        localStorage.removeItem('billnaw_deleted_staff_ids');
        try {
            sessionStorage.removeItem('billnaw_staff_token');
            sessionStorage.removeItem('billnaw_elevated_staff_token');
        } catch (e) {}

        if (typeof idb !== 'undefined') {
            if (typeof idb.delete === 'function') await idb.delete('cafe_staff').catch(() => {});
            else if (typeof idb.del === 'function') await idb.del('cafe_staff').catch(() => {});
            else if (typeof idb.clear === 'function') await idb.clear('cafe_staff').catch(() => {});

            if (typeof idb.clear === 'function') {
                await idb.clear('billnaw_sessions').catch(() => {});
                await idb.clear('billnaw_devices').catch(() => {});
            }
        }

        // Sessions, Device pairing & Terminal Lock states
        localStorage.removeItem('billnaw_active_sessions');
        localStorage.removeItem('billnaw_current_session_id');
        localStorage.removeItem('billnaw_authorized_devices');
        localStorage.removeItem('billnaw_session_revoked');
        localStorage.removeItem('billnaw_terminal_locked');
        localStorage.removeItem('billnaw_pin_verified_at');

        // Sync Queues
        localStorage.removeItem('billnaw_offline_sync_queue');

        // Reset in-memory staff & session references
        if (typeof staffList !== 'undefined') staffList = [];
        if (typeof currentStaff !== 'undefined') currentStaff = null;
        if (typeof window !== 'undefined') {
            window.staffList = [];
            window.currentStaff = null;
            window.currentRole = null;
            window.currentSessionId = null;
            window.activeStaffSessions = [];
            window.authorizedDevices = [];
        }
    } catch (purgeErr) {
        console.warn('[SessionEpoch] Stale cache purge error:', purgeErr);
    }

    // 3. Reset ghost table states in cafe_tables while keeping preserved drafts
    try {
        const targetTables = {};
        const totalTables = (typeof shopProfile !== 'undefined' && shopProfile && shopProfile.tableCount)
            ? Number(shopProfile.tableCount)
            : 10;
        const maxTableNum = Math.max(totalTables, ...Object.keys(preservedDrafts).map(Number).filter(n => !isNaN(n)));

        for (let i = 1; i <= maxTableNum; i++) {
            if (preservedDrafts[i]) {
                targetTables[i] = preservedDrafts[i];
            } else {
                targetTables[i] = { items: [], status: 'empty', savedTime: null, lastReminder: null };
            }
        }
        for (const [tId, tData] of Object.entries(preservedDrafts)) {
            if (!targetTables[tId]) {
                targetTables[tId] = tData;
            }
        }

        if (typeof tablesInfo !== 'undefined') {
            tablesInfo = targetTables;
        }
        if (typeof window !== 'undefined') {
            window.tablesInfo = targetTables;
        }

        if (typeof idb !== 'undefined' && typeof idb.set === 'function') {
            await idb.set('cafe_tables', targetTables).catch(() => {});
        }

        if (typeof syncTableUI === 'function') {
            try { syncTableUI(); } catch (e) {}
        }
        if (typeof updateCartUI === 'function') {
            try { updateCartUI(); } catch (e) {}
        }
    } catch (restoreErr) {
        console.warn('[SessionEpoch] Draft restoration error:', restoreErr);
    }

    // 4. Record updated epoch in localStorage
    try {
        localStorage.setItem('billnaw_data_epoch', APP_DATA_EPOCH);
        localStorage.setItem('billnaw_app_data_epoch', APP_DATA_EPOCH);
    } catch (storageErr) {
        console.warn('[SessionEpoch] Failed to persist epoch:', storageErr);
    }

    // 5. Prompt cashier/admin to cleanly authenticate
    const hasToken = Boolean(
        localStorage.getItem('billnaw_auth_token') ||
        (typeof sessionStorage !== 'undefined' && sessionStorage.getItem('billnaw_auth_token')) ||
        localStorage.getItem('billnaw_shop_session')
    );

    if (hasToken) {
        if (typeof lockTerminal === 'function') {
            lockTerminal(true);
        }
        if (typeof runBackgroundHealthCheck === 'function') {
            runBackgroundHealthCheck(false).catch(() => {});
        }
    } else {
        if (typeof openShopAuthModal === 'function') {
            openShopAuthModal(true);
        }
    }

    return { migrated: true, preservedDraftTables: Object.keys(preservedDrafts) };
}

if (typeof window !== 'undefined') {
    window.APP_DATA_EPOCH = APP_DATA_EPOCH;
    window.checkAndApplySessionEpoch = checkAndApplySessionEpoch;
}
if (typeof module !== 'undefined' && module.exports) {
    module.exports.APP_DATA_EPOCH = APP_DATA_EPOCH;
    module.exports.checkAndApplySessionEpoch = checkAndApplySessionEpoch;
}

// Global Lifecycle Wake Listeners (coalesced across visibilitychange, focus, pageshow to prevent WhatsApp-return storms)
if (typeof document !== 'undefined' && typeof document.addEventListener === 'function' && !_bgSyncListenersAttached) {
    _bgSyncListenersAttached = true;
    document.addEventListener('visibilitychange', () => {
        _scheduleLifecycleResumeRecovery('visibilitychange');
    });
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('focus', () => {
            _scheduleLifecycleResumeRecovery('focus');
        });
        window.addEventListener('pageshow', () => {
            _scheduleLifecycleResumeRecovery('pageshow');
        });
    }
}

function playKdsAudioChime() {
    if (localStorage.getItem('billnaw_kds_chime_disabled') === 'true') return;
    try {
        const AudioCtx = window.AudioContext || window.webkitAudioContext;
        if (!AudioCtx) return;
        const ctx = new AudioCtx();
        const osc = ctx.createOscillator();
        const gain = ctx.createGain();
        osc.connect(gain);
        gain.connect(ctx.destination);
        osc.type = 'sine';
        osc.frequency.setValueAtTime(587.33, ctx.currentTime);
        osc.frequency.exponentialRampToValueAtTime(880, ctx.currentTime + 0.15);
        gain.gain.setValueAtTime(0.2, ctx.currentTime);
        gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.6);
        osc.start(ctx.currentTime);
        osc.stop(ctx.currentTime + 0.6);
    } catch (e) {}
}
window.playKdsAudioChime = playKdsAudioChime;

function toggleKdsSound() {
    const disabled = localStorage.getItem('billnaw_kds_chime_disabled') === 'true';
    localStorage.setItem('billnaw_kds_chime_disabled', (!disabled) ? 'true' : 'false');
    const label = document.getElementById('kdsSoundLabel');
    if (label) label.innerText = !disabled ? 'Chime: OFF' : 'Chime: ON';
    if (disabled) playKdsAudioChime();
}
window.toggleKdsSound = toggleKdsSound;

async function checkDeviceAuthorizationStatus() {
    const isMaster = isMasterTerminal();
    if (isMaster) {
        const revOverlay = document.getElementById('deviceRevokedOverlay');
        if (revOverlay) revOverlay.style.display = 'none';
        const pairOverlay = document.getElementById('devicePairingOverlay');
        if (pairOverlay) pairOverlay.style.display = 'none';
        return;
    }

    const myDevId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
    const devices = window.authorizedDevices || [];
    const myRecord = devices.find(d => d.deviceId === myDevId || d.id === myDevId);

    if (!myRecord) {
        const localStatus = localStorage.getItem('billnaw_device_status');
        if (localStatus === 'REVOKED') {
            handleDeviceRevocation({ deviceId: myDevId });
        }
        return;
    }

    window.currentDeviceRecord = myRecord;

    if (myRecord.status === 'REVOKED') {
        await handleDeviceRevocation(myRecord);
        return;
    }

    if (myRecord.status === 'AUTHORIZED') {
        const wasPending = localStorage.getItem('billnaw_device_status') === 'PENDING';
        localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
        if (!localStorage.getItem('billnaw_device_auth_timestamp') || wasPending) {
            localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
        }
        if (myRecord.stationProfile) localStorage.setItem('billnaw_station_profile', myRecord.stationProfile);
        if (myRecord.deviceName) localStorage.setItem('billnaw_station_name', myRecord.deviceName);

        const revOverlay = document.getElementById('deviceRevokedOverlay');
        if (revOverlay) revOverlay.style.display = 'none';
        const pairOverlay = document.getElementById('devicePairingOverlay');
        if (pairOverlay) pairOverlay.style.display = 'none';

        if (wasPending) {
            if (typeof showToast === 'function') showToast(`Terminal Authorized: ${myRecord.deviceName || 'Ready'}`);
            if (typeof applyStationProfileRestrictions === 'function') {
                applyStationProfileRestrictions();
            }
            const targetView = (typeof resolveInitialViewForStation === 'function')
                ? resolveInitialViewForStation(myRecord.stationProfile)
                : 'pos';
            if (typeof switchView === 'function') {
                switchView(targetView);
            } else if (typeof switchTabDirect === 'function') {
                switchTabDirect(targetView);
            } else if (typeof switchTab === 'function') {
                switchTab(targetView);
            }
            if (typeof attachFirestoreListener === 'function') {
                attachFirestoreListener();
            }
        }
        return;
    }

    if (myRecord.status === 'PENDING') {
        // Option 1: Auto-Authorize on Store Login + Passive Audit
        localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
        localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
        hideDevicePairingOverlay();
        const myDevName = myRecord.deviceName || (typeof detectDefaultDeviceName === 'function' ? detectDefaultDeviceName(myDevId) : `Counter Terminal ${myDevId.slice(-4)}`);
        if (typeof registerDeviceToCloud === 'function') {
            registerDeviceToCloud(myDevId, myDevName, false);
        }
    }
}
window.checkDeviceAuthorizationStatus = checkDeviceAuthorizationStatus;

async function handleDeviceRevocation(deviceRecord) {
    if (localStorage.getItem('billnaw_is_master') === 'true') return;

    localStorage.setItem('billnaw_device_status', 'REVOKED');

    if (typeof window !== 'undefined' && typeof window.clearAllTenantLocalData === 'function') {
        await window.clearAllTenantLocalData();
    } else if (typeof clearAllTenantLocalData === 'function') {
        await clearAllTenantLocalData();
    }

    if (typeof clearCart === 'function') clearCart();
    window.cart = [];
    window.currentStaff = null;
    localStorage.removeItem('billnaw_active_staff');

    if (typeof window.unsubscribeFirestoreListeners === 'function') {
        window.unsubscribeFirestoreListeners();
    } else if (typeof firestoreUnsubscribe === 'function') {
        try { firestoreUnsubscribe(); } catch (e) {}
        firestoreUnsubscribe = null;
    }

    document.querySelectorAll('.modal-overlay').forEach(modal => {
        if (modal.id !== 'deviceRevokedOverlay') {
            modal.style.display = 'none';
        }
    });

    const revOverlay = document.getElementById('deviceRevokedOverlay');
    if (revOverlay) {
        revOverlay.style.display = 'flex';
        const idDisplay = document.getElementById('revokedDeviceIdDisplay');
        if (idDisplay) idDisplay.innerText = (deviceRecord && deviceRecord.deviceId) ? deviceRecord.deviceId : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id') || 'DEV_UNKNOWN');
    }
}
window.handleDeviceRevocation = handleDeviceRevocation;

function handleRequestNewPairing() {
    localStorage.removeItem('billnaw_device_status');
    localStorage.removeItem('billnaw_pairing_code');
    const revOverlay = document.getElementById('deviceRevokedOverlay');
    if (revOverlay) revOverlay.style.display = 'none';
    initDevicePairingFlow();
}
window.handleRequestNewPairing = handleRequestNewPairing;

function initDevicePairingFlow() {
    if (typeof isStoreAuthenticated === 'function' && !isStoreAuthenticated()) {
        hideDevicePairingOverlay();
        if (typeof openShopAuthModal === 'function') openShopAuthModal(true);
        return;
    }
    if (isMasterTerminal()) {
        hideDevicePairingOverlay();
        return;
    }
    const isExpired = checkDeviceAuthExpiration();
    if (isExpired) return;

    const status = getDeviceStatus();
    if (status === 'AUTHORIZED') {
        hideDevicePairingOverlay();
        return;
    }
    if (status === 'REVOKED') {
        showDeviceRevokedOverlay();
        return;
    }

    // Verify if another device is active for this store:
    const devices = window.authorizedDevices || [];
    const myDevId = (typeof getOrCreateDeviceId === 'function') ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
    const hasOtherActiveMaster = Array.isArray(devices) && devices.some(d => (d.deviceId !== myDevId && d.id !== myDevId) && (d.isMaster === true || d.status === 'AUTHORIZED'));

    // If no other device is active for this store yet, promote this authenticated device to Master
    if (!hasOtherActiveMaster && (!devices || devices.length === 0)) {
        if (typeof setMasterTerminal === 'function') setMasterTerminal(true);
        localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
        localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
        if (typeof registerMasterDeviceToCloud === 'function') registerMasterDeviceToCloud(myDevId);
        hideDevicePairingOverlay();
        return;
    }

    // Option 1: Auto-Authorize on Store Login + Passive Audit
    // Secondary device logged in with store credentials -> auto-authorize and register passively
    localStorage.setItem('billnaw_device_status', 'AUTHORIZED');
    localStorage.setItem('billnaw_device_auth_timestamp', Date.now().toString());
    hideDevicePairingOverlay();
    if (typeof registerDeviceToCloud === 'function') {
        const myDevName = (typeof detectDefaultDeviceName === 'function') ? detectDefaultDeviceName(myDevId) : `Counter Terminal ${myDevId.slice(-4)}`;
        registerDeviceToCloud(myDevId, myDevName, false);
    }
}
window.initDevicePairingFlow = initDevicePairingFlow;

function showDevicePairingOverlay() {
    if (typeof isStoreAuthenticated === 'function' && !isStoreAuthenticated()) {
        hideDevicePairingOverlay();
        if (typeof openShopAuthModal === 'function') openShopAuthModal(true);
        return;
    }
    const devStatus = (typeof getDeviceStatus === 'function') ? getDeviceStatus() : (localStorage.getItem('billnaw_device_status') || 'PENDING');
    const isSecondary = (typeof isSecondaryTerminal === 'function') ? isSecondaryTerminal() : (!isMasterTerminal());

    // 🔒 ZERO-STORE-DATA GATE: Secondary device in PENDING approval state must NEVER hide or bypass pairing overlay, even if isStoreAuthenticated() is true
    if (isSecondary && devStatus === 'PENDING') {
        // Enforce Zero-Store-Data Gate: keep pairing overlay active until Master Admin explicitly authorizes device
    } else if (typeof isStoreAuthenticated === 'function' && isStoreAuthenticated()) {
        if ((typeof getDeviceStatus === 'function' && getDeviceStatus() === 'AUTHORIZED') || localStorage.getItem('billnaw_device_status') === 'AUTHORIZED') {
            if (typeof checkDeviceAuthExpiration !== 'function' || !checkDeviceAuthExpiration()) {
                hideDevicePairingOverlay();
                return;
            }
        }
    } else if ((typeof getDeviceStatus === 'function' && getDeviceStatus() === 'AUTHORIZED') || localStorage.getItem('billnaw_device_status') === 'AUTHORIZED') {
        if (typeof checkDeviceAuthExpiration !== 'function' || !checkDeviceAuthExpiration()) {
            hideDevicePairingOverlay();
            return;
        }
    }
    const overlay = document.getElementById('devicePairingOverlay');
    if (!overlay) return;
    if (typeof window.setActiveAuthOverlay === 'function') {
        window.setActiveAuthOverlay('devicePairingOverlay');
    } else {
        overlay.style.zIndex = '1000025';
        overlay.style.display = 'flex';
    }
    
    const devId = getOrCreateDeviceId();
    let code = localStorage.getItem('billnaw_pairing_code');
    if (!code || !/^\d{6}$/.test(code)) {
        code = generatePairingCode();
        localStorage.setItem('billnaw_pairing_code', code);
    }
    
    const idEl = document.getElementById('pairingDeviceIdDisplay');
    if (idEl) idEl.innerText = devId;
    
    const codeEl = document.getElementById('pairingCodeDisplay');
    if (codeEl) codeEl.innerText = `${code.slice(0, 3)} ${code.slice(3)}`;
    
    const qrContainer = document.getElementById('pairingQrContainer');
    if (qrContainer && window.QRCode) {
        qrContainer.innerHTML = '';
        try {
            new QRCode(qrContainer, {
                text: JSON.stringify({ deviceId: devId, pairingCode: code }),
                width: 160,
                height: 160,
                colorDark: "#143832",
                colorLight: "#FAF7F4",
                correctLevel: QRCode.CorrectLevel.M
            });
        } catch(e) {}
    }
    
    registerPendingDeviceToCloud(devId, code);
}
window.showDevicePairingOverlay = showDevicePairingOverlay;

function hideDevicePairingOverlay() {
    const overlay = document.getElementById('devicePairingOverlay');
    if (overlay) overlay.style.display = 'none';
}
window.hideDevicePairingOverlay = hideDevicePairingOverlay;

function showDeviceRevokedOverlay() {
    const rev = document.getElementById('deviceRevokedOverlay');
    if (rev) rev.style.display = 'flex';
    const pair = document.getElementById('devicePairingOverlay');
    if (pair) pair.style.display = 'none';
    const idDisplay = document.getElementById('revokedDeviceIdDisplay');
    if (idDisplay) idDisplay.innerText = getOrCreateDeviceId();
}
window.showDeviceRevokedOverlay = showDeviceRevokedOverlay;

async function registerPendingDeviceToCloud(deviceId, pairingCode) {
    try {
        await dispatchBackendDeviceSync('pair_request', {
            deviceId,
            pairingCode,
            deviceName: 'Secondary Terminal',
            stationProfile: 'GENERAL_STATION',
            status: 'PENDING',
            isMaster: false,
            registeredAt: new Date().toISOString(),
            lastSeenAt: new Date().toISOString()
        });
    } catch (e) {
        console.warn('[DevicePairing] Pending device cloud registration notice:', e.message);
    }
}
window.registerPendingDeviceToCloud = registerPendingDeviceToCloud;

window.addEventListener('beforeinstallprompt', (e) => {
    e.preventDefault();
    deferredPrompt = e;
    const btn = document.getElementById('installAppBtn');
    if (btn) btn.style.display = 'flex';
});

window.addEventListener('appinstalled', () => {
    deferredPrompt = null;
    const btn = document.getElementById('installAppBtn');
    if (btn) btn.style.display = 'none';
    showToast("🎉 App installed successfully!");
});

async function installApp() {
    if (deferredPrompt) {
        deferredPrompt.prompt();
        const { outcome } = await deferredPrompt.userChoice;
        if (outcome === 'accepted') {
            showToast("📲 Installing billnaw POS...");
        } else {
            showToast("Installation postponed");
        }
        deferredPrompt = null;
        return;
    }

    const isStandalone = window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true;
    if (isStandalone) {
        showToast("ℹ️ App is already running in installed mode.");
        return;
    }

    const isIos = /iPad|iPhone|iPod/.test(navigator.userAgent) && !window.MSStream;
    if (isIos) {
        showToast("💡 On iOS: Tap Share ⎙ then 'Add to Home Screen'");
    } else {
        showToast("💡 Click the Install icon in your browser's address bar or menu");
    }
}
window.installApp = installApp;

function saveToLocal(domains = null) {
    if (!domains || typeof domains !== 'object') {
        idb.set('cafe_profile', shopProfile);
        idb.set('cafe_menu', menuItems);
        idb.set('cafe_categories', menuCategories);
        idb.set('cafe_history', orderHistory);
        idb.set('cafe_expenses', dailyExpenses);
        idb.set('cafe_tables', tablesInfo);
        idb.set('cafe_customers', customersList);
        idb.set('cafe_staff', staffList);
        return;
    }
    if (domains.profile) idb.set('cafe_profile', shopProfile);
    if (domains.menu) idb.set('cafe_menu', menuItems);
    if (domains.categories) idb.set('cafe_categories', menuCategories);
    if (domains.history) idb.set('cafe_history', orderHistory);
    if (domains.expenses) idb.set('cafe_expenses', dailyExpenses);
    if (domains.tables) idb.set('cafe_tables', tablesInfo);
    if (domains.customers) idb.set('cafe_customers', customersList);
    if (domains.staff) idb.set('cafe_staff', staffList);
}
window.saveToLocal = saveToLocal;

// Active-tab visibility helpers so background syncs never rebuild hidden tab DOMs
const _dirtyRenderTabs = new Set();
window._dirtyRenderTabs = _dirtyRenderTabs;

function _isViewActive(viewId) {
    if (typeof document === 'undefined') return true;
    const el = document.getElementById(viewId);
    return Boolean(el && el.classList.contains('active'));
}

function _isOverlayVisible(elId) {
    if (typeof document === 'undefined') return false;
    const el = document.getElementById(elId);
    if (!el) return false;
    if (el.classList.contains('open') || el.classList.contains('show') || el.classList.contains('active')) return true;
    return Boolean(el.style && el.style.display && el.style.display !== 'none');
}

let _rafUiUpdateId = null;
let _pendingUiDomains = null;

function scheduleUIUpdate(dirtyDomains = null) {
    if (!dirtyDomains || typeof dirtyDomains !== 'object') {
        _pendingUiDomains = null; // null = full refresh of active view
    } else if (_pendingUiDomains === null && _rafUiUpdateId !== null) {
        // Keep full refresh pending
    } else {
        _pendingUiDomains = _pendingUiDomains ? { ..._pendingUiDomains } : {};
        Object.keys(dirtyDomains).forEach((k) => {
            if (dirtyDomains[k]) _pendingUiDomains[k] = true;
        });
    }

    // In headless Node/test sandboxes without rAF, execute deterministically and synchronously
    if (typeof requestAnimationFrame !== 'function') {
        const snapshot = _pendingUiDomains;
        _pendingUiDomains = null;
        updateAllUI(snapshot);
        return;
    }

    if (_rafUiUpdateId !== null) return;
    _rafUiUpdateId = requestAnimationFrame(() => {
        _rafUiUpdateId = null;
        const snapshot = _pendingUiDomains;
        _pendingUiDomains = null;
        updateAllUI(snapshot);
    });
}
window.scheduleUIUpdate = scheduleUIUpdate;

function updateAllUI(dirtyDomains = null) {
    const safe = (fn) => { try { if (typeof fn === 'function') fn(); } catch(e) { console.warn('Render error:', e); } };
    const isFull = !dirtyDomains || typeof dirtyDomains !== 'object';
    const want = (key) => isFull || Boolean(dirtyDomains[key]);

    // 1. Always-visible topbar/chrome updates (lightweight)
    if (want('profile') && typeof updateProfileVisuals === 'function') safe(updateProfileVisuals);
    if ((want('tables') || want('profile')) && typeof syncTableUI === 'function') safe(syncTableUI);

    // 2. Active POS view (#pos)
    if (_isViewActive('pos')) {
        if ((want('tables') || want('profile')) && typeof renderTables === 'function') safe(renderTables);
        if ((want('categories') || want('menu')) && typeof renderCategoryFilters === 'function') safe(renderCategoryFilters);
        if ((want('menu') || want('categories')) && typeof renderMenuUI === 'function') safe(renderMenuUI);
        if ((want('tables') || want('menu') || want('profile')) && typeof updateCartUI === 'function') safe(updateCartUI);
        if ((want('tables') || want('menu') || want('profile')) && typeof syncMenuUIQuantities === 'function') safe(syncMenuUIQuantities);
        if (want('customers') && typeof populateCheckoutCustomerDropdown === 'function') safe(populateCheckoutCustomerDropdown);
        _dirtyRenderTabs.delete('pos');
    } else if (want('tables') || want('menu') || want('categories') || want('customers')) {
        _dirtyRenderTabs.add('pos');
    }

    // 3. Active Fullscreen Tables view (#tables)
    if (_isViewActive('tables')) {
        if ((want('tables') || want('profile')) && typeof renderTablesView === 'function') safe(renderTablesView);
        if ((want('tables') || want('menu') || want('profile')) && _isOverlayVisible('cartDrawer') && typeof updateCartUI === 'function') safe(updateCartUI);
        _dirtyRenderTabs.delete('tables');
    } else if (want('tables')) {
        _dirtyRenderTabs.add('tables');
    }

    // 4. Active Menu Catalog view (#menu) or open Menu Item modal
    if (_isViewActive('menu') || _isOverlayVisible('menuItemModal')) {
        if ((want('categories') || want('menu')) && typeof renderCategoryDropdown === 'function') safe(renderCategoryDropdown);
        if ((want('categories') || want('menu')) && typeof renderCategoryListUI === 'function') safe(renderCategoryListUI);
        if ((want('menu') || want('categories')) && typeof renderMenuCatalogUI === 'function') safe(renderMenuCatalogUI);
        _dirtyRenderTabs.delete('menu');
    } else if (want('menu') || want('categories')) {
        _dirtyRenderTabs.add('menu');
    }

    // 5. Active Customers view (#customers)
    if (_isViewActive('customers')) {
        if (want('customers') && typeof renderCustomersUI === 'function') safe(renderCustomersUI);
        _dirtyRenderTabs.delete('customers');
    } else if (want('customers')) {
        _dirtyRenderTabs.add('customers');
    }

    // 6. Active Khata view (#khata)
    if (_isViewActive('khata')) {
        if (want('khata') && typeof renderKhataUI === 'function') safe(renderKhataUI);
        _dirtyRenderTabs.delete('khata');
    } else if (want('khata')) {
        _dirtyRenderTabs.add('khata');
    }

    // 7. Active Staff / Settings views (#staff / #settings)
    if (_isViewActive('staff') || _isViewActive('settings')) {
        if (want('staff') && typeof renderStaffManagementUI === 'function') safe(renderStaffManagementUI);
        if (_isViewActive('settings')) {
            if (want('profile') && typeof generateSettingsQRPreview === 'function') safe(generateSettingsQRPreview);
            // Lazy-load AI quota only when Settings view or AI Quota modal is visibly open (saves Netlify invocations)
            if (want('profile') && _isViewActive('settings') && typeof refreshAiQuotaDisplay === 'function') safe(() => refreshAiQuotaDisplay(false));
            _dirtyRenderTabs.delete('settings');
        }
        if (_isViewActive('staff')) _dirtyRenderTabs.delete('staff');
    } else {
        if (want('staff')) _dirtyRenderTabs.add('staff');
        if (want('profile')) _dirtyRenderTabs.add('settings');
    }

    // 8. Staff Lock Screen & Profile Selector overlays: refresh live only when visible
    if (want('staff')) {
        if ((_isOverlayVisible('loginOverlay') || _isOverlayVisible('shopAuthModal')) && typeof renderLoginStaffPicker === 'function') {
            safe(renderLoginStaffPicker);
        }
        if (_isOverlayVisible('staffProfileSelector') && typeof window !== 'undefined' && typeof window._renderStaffProfileCards === 'function') {
            safe(window._renderStaffProfileCards);
        }
    }

    // 9. Active Dashboard / Reports view (#dashboard)
    if (_isViewActive('dashboard')) {
        if ((want('expenses') || want('history')) && typeof renderExpensesUI === 'function') safe(renderExpensesUI);
        if ((want('history') || want('expenses') || want('profile')) && typeof renderDashboardAnalytics === 'function') safe(renderDashboardAnalytics);
        _dirtyRenderTabs.delete('dashboard');
    } else if (want('history') || want('expenses')) {
        _dirtyRenderTabs.add('dashboard');
    }

    // 10. Active KDS view (#kds)
    if (_isViewActive('kds')) {
        if ((want('kots') || want('tables')) && typeof renderKdsUI === 'function') safe(renderKdsUI);
        _dirtyRenderTabs.delete('kds');
    } else if (want('kots')) {
        _dirtyRenderTabs.add('kds');
    }
}
window.updateAllUI = updateAllUI;

async function runPendingCleanUpgradeResync() {
    if (typeof localStorage === 'undefined') return { resynced: false };
    const pendingVer = localStorage.getItem('billnaw_pending_clean_resync');
    if (!pendingVer) return { resynced: false };

    const activeToken = localStorage.getItem('billnaw_auth_token') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_auth_token') : null);
    const authMode = localStorage.getItem('billnaw_auth_mode');
    if (!activeToken || authMode !== 'authenticated') {
        try { localStorage.removeItem('billnaw_pending_clean_resync'); } catch (e) {}
        return { resynced: false, reason: 'unauthenticated' };
    }

    let storeCode = localStorage.getItem('billnaw_store_code') || localStorage.getItem('billnaw_shop_code') || localStorage.getItem('billnaw_active_store_id') || '';
    try {
        if (!storeCode) {
            const rawSess = localStorage.getItem('billnaw_shop_session');
            if (rawSess) {
                const parsed = JSON.parse(rawSess);
                storeCode = parsed?.storeCode || parsed?.shop?.storeCode || '';
            }
        }
        if (!storeCode && typeof atob === 'function' && activeToken.split('.').length === 3) {
            const payloadB64 = activeToken.split('.')[1].replace(/-/g, '+').replace(/_/g, '/');
            const padded = payloadB64 + '='.repeat((4 - (payloadB64.length % 4)) % 4);
            const jwtPayload = JSON.parse(atob(padded));
            if (jwtPayload && jwtPayload.storeCode) {
                storeCode = String(jwtPayload.storeCode).trim();
            }
        }
    } catch (e) {}
    if (!storeCode) {
        if (typeof window.hideCloudSyncOverlay === 'function') window.hideCloudSyncOverlay(true);
        return { resynced: false, reason: 'missing_store_code' };
    }

    if (typeof window.showCloudSyncOverlay === 'function') {
        window.showCloudSyncOverlay(`Upgrading to v${pendingVer} — Verifying shop session...`);
    }
    if (typeof window.setCloudSyncProgress === 'function') {
        window.setCloudSyncProgress(25, 'Verifying authentication & shop identity...');
    }

    try {
        const resyncUrl = '/api/sync/store-data?storeCode=' + encodeURIComponent(storeCode) + '&fresh=' + Date.now();
        let res = await fetch(resyncUrl, {
            headers: {
                'Authorization': `Bearer ${activeToken}`,
                'Cache-Control': 'no-cache'
            }
        });

        const fatalShopReasons = new Set(['SESSION_REVOKED', 'TENANT_MISMATCH', 'DEVICE_REVOKED', 'TOKEN_REVOKED']);
        if (res.status === 401 && res.headers && res.headers.get('x-staff-token-invalid') === '1') {
            let firstReason = '';
            try {
                const errJson = await res.clone().json().catch(() => null);
                firstReason = String(errJson?.reason || '').trim().toUpperCase();
            } catch (_) {}
            if (!fatalShopReasons.has(firstReason)) {
                // Expired 24h staff PIN token: clear stale staff tokens and retry clean shop resync ONCE without x-staff-token
                // so staffList/menu/tables still hydrate cleanly after applyAppUpdate(), then lock cleanly to PIN pad.
                if (typeof clearSignedStaffTokens === 'function') {
                    clearSignedStaffTokens('all');
                }
                try {
                    localStorage.removeItem('billnaw_staff_token');
                    localStorage.removeItem('billnaw_pin_verified_at');
                    localStorage.removeItem('billnaw_last_staff_id');
                    if (typeof sessionStorage !== 'undefined') {
                        sessionStorage.removeItem('billnaw_staff_token');
                        sessionStorage.removeItem('billnaw_elevated_staff_token');
                    }
                } catch (_) {}
                res = await fetch(resyncUrl, {
                    headers: {
                        'Authorization': `Bearer ${activeToken}`,
                        'Cache-Control': 'no-cache'
                    }
                });
            }
        }

        if (res.status === 401 || res.status === 403) {
            const isStaffTokenRejected = Boolean(res.headers && res.headers.get('x-staff-token-invalid') === '1');
            let rejectReason = '';
            try {
                const errJson = await res.clone().json().catch(() => null);
                rejectReason = String(errJson?.reason || '').trim().toUpperCase();
            } catch (_) {}

            // Never wipe the shop login if only the 24h staff PIN token expired or a non-fatal role 403 occurred
            if (res.status === 401 && isStaffTokenRejected && !fatalShopReasons.has(rejectReason)) {
                if (typeof window.hideCloudSyncOverlay === 'function') window.hideCloudSyncOverlay(true);
                if (typeof lockTerminal === 'function') lockTerminal(false);
                return { resynced: false, reason: 'staff_token_invalid' };
            }

            const shouldWipeShopSession = res.status === 401 || fatalShopReasons.has(rejectReason);
            if (!shouldWipeShopSession) {
                try { localStorage.removeItem('billnaw_pending_clean_resync'); } catch (_) {}
                if (typeof window.hideCloudSyncOverlay === 'function') window.hideCloudSyncOverlay(true);
                if (typeof showToast === 'function') {
                    showToast('Upgrade sync restricted for current role. Sign in with Manager/Admin PIN if needed.', 'warning');
                }
                return { resynced: false, reason: 'role_forbidden' };
            }

            // Shop JWT expired or revoked on backend: wipe stale tenant caches & prompt secure Login (not Signup)
            try {
                localStorage.removeItem('billnaw_pending_clean_resync');
                if (typeof window !== 'undefined' && typeof window.clearAllTenantLocalData === 'function') {
                    await window.clearAllTenantLocalData();
                } else if (typeof clearAllTenantLocalData === 'function') {
                    await clearAllTenantLocalData();
                }
                if (typeof sessionStorage !== 'undefined') sessionStorage.removeItem('billnaw_auth_token');
                localStorage.removeItem('billnaw_auth_token');
                localStorage.removeItem('billnaw_auth_mode');
                localStorage.removeItem('billnaw_shop_session');
            } catch (e) {}
            window._resyncAuthRejected = true;
            if (typeof window.hideCloudSyncOverlay === 'function') window.hideCloudSyncOverlay(true);
            if (typeof window.openShopAuthModal === 'function') window.openShopAuthModal(true);
            if (typeof window.switchShopAuthTab === 'function') window.switchShopAuthTab('login');
            return { resynced: false, reason: 'auth_rejected' };
        }

        if (!res.ok) {
            // Preserve billnaw_pending_clean_resync so clean resync retries on next boot/reconnect — NEVER mask 5xx/429 as synced!
            window._v3ResyncFailed = true;
            if (typeof window.hideCloudSyncOverlay === 'function') window.hideCloudSyncOverlay(true);
            if (typeof showToast === 'function') {
                showToast('Cloud sync paused (server busy). Reload once connected to finish v' + pendingVer + ' sync.', 'warning');
            }
            return { resynced: false, reason: 'http_' + res.status };
        }

        if (typeof window.setCloudSyncProgress === 'function') {
            window.setCloudSyncProgress(65, 'Loading latest menu, staff roles & invoices...');
        }
        const cloudData = await res.json();
        if (cloudData && typeof handleRemoteFirestoreUpdate === 'function') {
            handleRemoteFirestoreUpdate(cloudData);
        }
        if (typeof window.setCloudSyncProgress === 'function') {
            window.setCloudSyncProgress(92, 'Finalizing clean v' + pendingVer + ' workspace...');
        }

        let hasValidPreservedShift = false;
        try {
            localStorage.removeItem('billnaw_pending_clean_resync');
            localStorage.setItem('billnaw_pos_version', pendingVer);
            localStorage.setItem('billnaw_app_schema_version', pendingVer);
            localStorage.setItem('billnaw_data_epoch', APP_DATA_EPOCH);
            const activeStaffJson = localStorage.getItem('billnaw_active_staff');
            const activeStaffTok = localStorage.getItem('billnaw_staff_token') || (typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('billnaw_staff_token') : '');
            const pinVerifiedAt = Number(localStorage.getItem('billnaw_pin_verified_at') || 0);
            const shiftAgeMs = pinVerifiedAt > 0 ? (Date.now() - pinVerifiedAt) : Infinity;
            hasValidPreservedShift = Boolean(activeStaffJson && activeStaffTok && shiftAgeMs >= 0 && shiftAgeMs < (24 * 60 * 60 * 1000));
            if (hasValidPreservedShift) {
                localStorage.removeItem('billnaw_terminal_locked');
            } else {
                localStorage.removeItem('billnaw_active_staff');
                localStorage.removeItem('billnaw_pin_verified_at');
                localStorage.setItem('billnaw_terminal_locked', 'true');
            }
            if (typeof window !== 'undefined' && window.location && window.location.search && window.location.search.includes('upgraded=1')) {
                window.history.replaceState({}, document.title, window.location.pathname);
            }
        } catch (e) {}

        window._justCompletedV3CleanResync = true;
        if (typeof window.hideCloudSyncOverlay === 'function') {
            window.hideCloudSyncOverlay(true);
        }
        if (!hasValidPreservedShift) {
            if (typeof window.showStaffProfileSelector === 'function') {
                window.showStaffProfileSelector((window.shopProfile && window.shopProfile.name) || '');
            } else if (typeof window.lockTerminal === 'function') {
                window.lockTerminal(false);
            } else if (typeof lockTerminal === 'function') {
                lockTerminal(false);
            }
        }
        if (typeof showToast === 'function') {
            showToast(
                hasValidPreservedShift
                    ? `Billnaw POS v${pendingVer} synced cleanly. Your active shift is ready.`
                    : `Billnaw POS v${pendingVer} synced cleanly. Select your staff profile & PIN.`,
                'success'
            );
        }
        return { resynced: true, version: pendingVer };
    } catch (err) {
        console.warn('[v3CleanResync] Network error — keeping pending resync flag for retry:', err?.message || err);
        window._v3ResyncFailed = true;
        if (typeof window.hideCloudSyncOverlay === 'function') window.hideCloudSyncOverlay(true);
        if (typeof showToast === 'function') {
            showToast('Offline during v' + pendingVer + ' sync. Reconnect & reload to finish cloud resync.', 'warning');
        }
        return { resynced: false, reason: 'network_error' };
    }
}
window.runPendingCleanUpgradeResync = runPendingCleanUpgradeResync;

async function initDatabase() {
    await idb.init();
    if (typeof runPendingCleanUpgradeResync === 'function') {
        try {
            await runPendingCleanUpgradeResync();
        } catch (resyncErr) {
            console.warn('[v3CleanResync] initDatabase notice:', resyncErr);
        }
    }
    if (typeof checkAndApplySessionEpoch === 'function' && !(typeof window !== 'undefined' && window._v3ResyncFailed)) {
        try {
            await checkAndApplySessionEpoch();
        } catch (epochErr) {
            console.warn('[SessionEpoch] initDatabase epoch check notice:', epochErr);
        }
    }

    // Multi-Account Device Isolation: Run BEFORE hydrating or self-healing old tenant data into shopProfile/IDB
    try {
        let sessionObj = null;
        try {
            const sessionRawPre = localStorage.getItem('billnaw_shop_session');
            if (sessionRawPre) sessionObj = JSON.parse(sessionRawPre);
        } catch (e) {}

        let currentEmail = (
            localStorage.getItem('billnaw_auth_email') ||
            sessionObj?.user?.email ||
            sessionObj?.shop?.ownerEmail ||
            sessionObj?.shop?.email ||
            ''
        ).toLowerCase().trim();
        let lastDeviceEmail = (localStorage.getItem('billnaw_last_device_email') || '').toLowerCase().trim();
        let currentStoreCode = (
            sessionObj?.storeCode ||
            localStorage.getItem('billnaw_store_code') ||
            (shopProfile && shopProfile.storeCode) ||
            ''
        ).toUpperCase().trim();
        let lastStoreCode = (localStorage.getItem('billnaw_last_store_code') || '').toUpperCase().trim();

        const isPlaceholder = (c) => !c || c === 'BILLNAW' || c === 'DEFAULT_SHOP' || c === 'CAFE';
        const isGenuineEmailSwitch = Boolean(lastDeviceEmail && currentEmail && lastDeviceEmail !== currentEmail);
        const isGenuineStoreSwitch = Boolean(!isPlaceholder(lastStoreCode) && !isPlaceholder(currentStoreCode) && lastStoreCode !== currentStoreCode);

        if (isGenuineEmailSwitch || isGenuineStoreSwitch) {
            console.log(`[AUTH ISOLATION] Account switch detected (${lastDeviceEmail}/${lastStoreCode} -> ${currentEmail}/${currentStoreCode}). Wiping previous tenant cache.`);
            if (typeof idb !== 'undefined' && idb.clear) {
                await idb.clear('cafe_menu').catch(() => {});
                await idb.clear('cafe_history').catch(() => {});
                await Promise.all(TENANT_IDB_STORES.map(s => idb.clear(s).catch(() => {})));
                try {
                    if (typeof idbMemoryStore === 'object' && idbMemoryStore) {
                        Object.keys(idbMemoryStore).forEach(k => {
                            if (k.startsWith('billnaw_device_') || k.startsWith('billnaw_session_')) {
                                delete idbMemoryStore[k];
                            }
                        });
                    }
                    if (idb.db && idb.db.objectStoreNames) {
                        ['orders', 'kot_records', 'menu_items'].forEach(storeName => {
                            if (idb.db.objectStoreNames.contains(storeName)) {
                                try {
                                    const tx = idb.db.transaction(storeName, 'readwrite');
                                    tx.objectStore(storeName).clear();
                                } catch (e) {}
                            }
                        });
                    }
                } catch (e) {}
            }
            TENANT_CACHE_LOCALSTORAGE_KEYS.forEach(k => {
                try { localStorage.removeItem(k); } catch (e) {}
            });
            resetBackendSyncQueues();
            _lastPersistedTableState = {};
            shopProfile = { name: '', storeCode: currentStoreCode };
            menuItems = [];
            window.menuItems = menuItems;
            menuCategories = ["All", "Snacks", "Beverages", "Main Course"];
            window.menuCategories = menuCategories;
            orderHistory = [];
            window.orderHistory = orderHistory;
            dailyExpenses = [];
            window.dailyExpenses = dailyExpenses;
            customersList = [];
            window.customersList = customersList;
            if (typeof window !== 'undefined' && typeof window.resetKhataState === 'function') window.resetKhataState();
            else if (typeof window !== 'undefined') window.khataList = [];
            staffList = [];
            window.staffList = staffList;
            tablesInfo = {};
            window.tablesInfo = tablesInfo;
            currentCart = [];
            window.cart = [];
            window.currentMenuVersion = 0;
            window.authorizedDevices = [];
            window.activeStaffSessions = [];
            window.currentDeviceRecord = null;
        }
        if (currentEmail) {
            localStorage.setItem('billnaw_last_device_email', currentEmail);
        }
        if (currentStoreCode && !isPlaceholder(currentStoreCode)) {
            localStorage.setItem('billnaw_last_store_code', currentStoreCode);
        }
    } catch (err) {
        console.warn('Device isolation error:', err);
    }

    // 0. Supreme Authority: Authenticated Cloud Shop Session
    try {
        const authMode = localStorage.getItem('billnaw_auth_mode');
        const sessionRaw = localStorage.getItem('billnaw_shop_session');
        if (sessionRaw) {
            const session = JSON.parse(sessionRaw);
            if (session && session.shop) {
                if (session.shop.name && session.shop.name !== 'billnaw' && session.shop.name !== 'My Cafe') {
                    shopProfile.name = session.shop.name;
                }
                if (session.shop.profile && typeof session.shop.profile === 'object') {
                    const sp = session.shop.profile;
                    if (sp.name && sp.name !== 'billnaw' && sp.name !== 'My Cafe') shopProfile.name = sp.name;
                    if (sp.logo && !shopProfile.logo) shopProfile.logo = sp.logo;
                    if (sp.address && !shopProfile.address) shopProfile.address = sp.address;
                    if (sp.phone && !shopProfile.phone) shopProfile.phone = sp.phone;
                }
                if (session.shop.logo && !shopProfile.logo) {
                    shopProfile.logo = session.shop.logo;
                }
                if (session.shop.address && !shopProfile.address) {
                    shopProfile.address = session.shop.address;
                }
                if (session.shop.phone && !shopProfile.phone) {
                    shopProfile.phone = session.shop.phone;
                }
            }
            if (session && session.storeCode) {
                shopProfile.storeCode = session.storeCode;
                myClientID = session.storeCode;
                window.myClientID = myClientID;
                try { localStorage.setItem('billnaw_store_code', session.storeCode); } catch(e) {}
            }
        }
    } catch(e) {}

    // 1. Recover from LocalStorage Redundant Snapshot (survives IDB reset/cache clear)
    try {
        const rawLocalProfile = localStorage.getItem('billnaw_store_profile');
        if (rawLocalProfile) {
            const parsed = JSON.parse(rawLocalProfile);
            if (parsed && typeof parsed === 'object') {
                if (parsed.name && parsed.name !== 'billnaw' && parsed.name !== 'My Cafe') {
                    shopProfile.name = parsed.name;
                }
                shopProfile = { ...shopProfile, ...parsed };
            }
        }
    } catch(e) {}

    // 2. Recover from Discrete Backup Keys (survives partial storage eviction)
    try {
        const savedName = localStorage.getItem('billnaw_shop_name');
        if (savedName && savedName !== 'billnaw' && savedName !== 'My Cafe') shopProfile.name = savedName;
        const savedPhone = localStorage.getItem('billnaw_shop_phone') || localStorage.getItem('billnaw_auth_phone');
        if (savedPhone) { shopProfile.phone = savedPhone; shopProfile.ownerPhone = savedPhone; }
        const savedAddr = localStorage.getItem('billnaw_shop_address');
        if (savedAddr) shopProfile.address = savedAddr;
        const savedFssai = localStorage.getItem('billnaw_shop_fssai');
        if (savedFssai) shopProfile.fssai = savedFssai;
        const savedGstin = localStorage.getItem('billnaw_shop_gstin');
        if (savedGstin) shopProfile.gstin = savedGstin;
        const savedUpi = localStorage.getItem('billnaw_shop_upi_id');
        if (savedUpi) shopProfile.upiId = savedUpi;
        const savedQr = localStorage.getItem('billnaw_shop_show_qr');
        if (savedQr !== null) shopProfile.showQr = (savedQr === 'true');
        const savedQrMode = localStorage.getItem('billnaw_shop_qr_mode');
        if (savedQrMode === 'normal' || savedQrMode === 'dynamic') shopProfile.qrMode = savedQrMode;
        const savedLogo = localStorage.getItem('billnaw_shop_logo');
        if (savedLogo && !shopProfile.logo) shopProfile.logo = savedLogo;
        const savedGstMode = localStorage.getItem('billnaw_gst_mode');
        if (savedGstMode) shopProfile.gstMode = savedGstMode;
        const savedGstRate = localStorage.getItem('billnaw_default_gst_rate');
        if (savedGstRate) shopProfile.defaultGstRate = parseFloat(savedGstRate) || 5;
        const savedAdminPinHash = localStorage.getItem('billnaw_admin_pin_hash');
        if (savedAdminPinHash && !shopProfile.adminPinHash) shopProfile.adminPinHash = savedAdminPinHash;
    } catch(e) {}

    // 3. Load from IndexedDB
    const storedProfile = await idb.get('cafe_profile');
    if (storedProfile && typeof storedProfile === 'object') {
        const pName = storedProfile.name;
        const isLegacyOrPlaceholder = !pName || pName === 'The Bong Bhoj Terminal' || pName === 'The Bong Bhoj' || pName === 'Billnaw Cafe' || pName === 'My Cafe' || pName === 'billnaw';
        if (isLegacyOrPlaceholder) {
            delete storedProfile.name;
        }
        shopProfile = { ...shopProfile, ...storedProfile };
    }
    if (!shopProfile.logo) {
        try {
            const idbLogo = await idb.get('cafe_logo');
            if (idbLogo) shopProfile.logo = idbLogo;
        } catch(e) {}
    }
    if (!shopProfile.startInvoiceNo) shopProfile.startInvoiceNo = 1001;
    if (shopProfile.adminPinHash) {
        try { localStorage.setItem('billnaw_admin_pin_hash', shopProfile.adminPinHash); } catch(e) {}
    } else {
        const savedAdminPinHash = localStorage.getItem('billnaw_admin_pin_hash');
        if (savedAdminPinHash) shopProfile.adminPinHash = savedAdminPinHash;
    }
    window.shopProfile = shopProfile;

    // Self-heal storage layers
    try {
        idb.set('cafe_profile', shopProfile);
        localStorage.setItem('billnaw_store_profile', JSON.stringify(shopProfile));
        if (shopProfile.logo) {
            idb.set('cafe_logo', shopProfile.logo);
            if (shopProfile.logo.length < 2000000) localStorage.setItem('billnaw_shop_logo', shopProfile.logo);
        }
        if (shopProfile.name && shopProfile.name !== 'billnaw' && shopProfile.name !== 'My Cafe') {
            localStorage.setItem('billnaw_shop_name', shopProfile.name);
        }
    } catch(e) {}

    // 4. Proactive Cloud Rehydration: Reconcile latest store identity from Firestore
    try {
        if (window.firestoreDB && window.firestoreDoc && window.firestoreGetDoc && typeof getStoreDocRef === 'function') {
            const storeDocRef = getStoreDocRef();
            if (storeDocRef) {
                window.firestoreGetDoc(storeDocRef).then(snap => {
                    if (snap && snap.exists && snap.exists()) {
                        const rData = snap.data();
                        if (rData && rData.profile) {
                            const existingPinHash = shopProfile?.adminPinHash || localStorage.getItem('billnaw_admin_pin_hash');
                            const existingLogo = shopProfile?.logo || localStorage.getItem('billnaw_shop_logo');
                            const existingName = (shopProfile?.name && shopProfile.name !== 'billnaw' && shopProfile.name !== 'My Cafe') 
                                ? shopProfile.name 
                                : (localStorage.getItem('billnaw_shop_name') && localStorage.getItem('billnaw_shop_name') !== 'billnaw' && localStorage.getItem('billnaw_shop_name') !== 'My Cafe' ? localStorage.getItem('billnaw_shop_name') : null);
                            const existingTableCount = parseInt(shopProfile?.tableCount || localStorage.getItem('billnaw_table_count') || 0, 10);
                            const incomingTableCount = parseInt(rData.profile.tableCount || 0, 10);
                            let highestOccupiedTable = 0;
                            if (typeof tablesInfo === 'object' && tablesInfo) {
                                Object.keys(tablesInfo).forEach(k => {
                                    const n = parseInt(k, 10);
                                    if (!isNaN(n) && tablesInfo[n]?.items?.length > 0 && n > highestOccupiedTable) {
                                        highestOccupiedTable = n;
                                    }
                                });
                            }

                            shopProfile = { ...shopProfile, ...rData.profile };
                            const resolvedTableCount = incomingTableCount > 0 ? incomingTableCount : (existingTableCount > 0 ? existingTableCount : 5);
                            shopProfile.tableCount = Math.max(resolvedTableCount, highestOccupiedTable);
                            if (!shopProfile.logo && existingLogo) shopProfile.logo = existingLogo;
                            if (existingName && (!rData.profile.name || rData.profile.name === 'My Cafe' || rData.profile.name === 'billnaw')) {
                                shopProfile.name = existingName;
                            }
                            if (!shopProfile.adminPinHash && existingPinHash) shopProfile.adminPinHash = existingPinHash;

                            window.shopProfile = shopProfile;
                            idb.set('cafe_profile', shopProfile);
                            if (shopProfile.logo) {
                                idb.set('cafe_logo', shopProfile.logo);
                            }
                            try { localStorage.setItem('billnaw_store_profile', JSON.stringify(shopProfile)); } catch(e) {}
                            try { if (shopProfile.name) localStorage.setItem('billnaw_shop_name', shopProfile.name); } catch(e) {}
                            try { if (shopProfile.phone) localStorage.setItem('billnaw_shop_phone', shopProfile.phone); } catch(e) {}
                            try { if (shopProfile.address) localStorage.setItem('billnaw_shop_address', shopProfile.address); } catch(e) {}
                            try { if (shopProfile.fssai) localStorage.setItem('billnaw_shop_fssai', shopProfile.fssai); } catch(e) {}
                            try { if (shopProfile.gstin) localStorage.setItem('billnaw_shop_gstin', shopProfile.gstin); } catch(e) {}
                            try { if (shopProfile.upiId) localStorage.setItem('billnaw_shop_upi_id', shopProfile.upiId); } catch(e) {}
                            try { localStorage.setItem('billnaw_shop_show_qr', shopProfile.showQr ? 'true' : 'false'); } catch(e) {}
                            try { localStorage.setItem('billnaw_shop_qr_mode', shopProfile.qrMode === 'normal' ? 'normal' : 'dynamic'); } catch(e) {}
                            try { if (shopProfile.gstMode) localStorage.setItem('billnaw_gst_mode', shopProfile.gstMode); } catch(e) {}
                            try { if (shopProfile.defaultGstRate !== undefined) localStorage.setItem('billnaw_default_gst_rate', String(shopProfile.defaultGstRate)); } catch(e) {}
                            try { if (shopProfile.logo && shopProfile.logo.length < 2000000) localStorage.setItem('billnaw_shop_logo', shopProfile.logo); } catch(e) {}
                            if (typeof updateProfileVisuals === 'function') updateProfileVisuals();
                        }
                    }
                }).catch(() => {});
            }
        }
    } catch(e) {}

    const storedMenu = await idb.get('cafe_menu');
    const isAuth = (typeof isStoreAuthenticated === 'function') 
        ? isStoreAuthenticated() 
        : Boolean(localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_shop_session') || localStorage.getItem('billnaw_auth_mode') === 'authenticated');
    const isExplicitDemoMode = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'demo');

    // Never allow leftover 4-item preset demo menu in IndexedDB to pollute an authenticated shop!
    const storedMenuIsTemplate = Array.isArray(storedMenu) && isDefaultTemplateMenu(storedMenu);
    if (storedMenu && Array.isArray(storedMenu) && storedMenu.length > 0 && !(isAuth && storedMenuIsTemplate)) {
        menuItems = storedMenu;
        window.menuItems = menuItems;
    } else if (isAuth || isMenuCustomized()) {
        // Authenticated shop or customized menu: check if non-template menu was saved in shop session
        let sessionMenu = null;
        try {
            const raw = localStorage.getItem('billnaw_shop_session');
            if (raw) {
                const s = JSON.parse(raw);
                if (Array.isArray(s?.shop?.menu) && s.shop.menu.length > 0 && !isDefaultTemplateMenu(s.shop.menu)) {
                    sessionMenu = s.shop.menu;
                }
            }
        } catch(e) {}
        if (sessionMenu) {
            menuItems = sessionMenu;
            window.menuItems = menuItems;
            await idb.set('cafe_menu', menuItems);
        } else {
            // Keep existing real menu if non-empty, else empty array while authoritative cloud sync hydrates. NEVER inject 4-item preset!
            if (!Array.isArray(menuItems) || isDefaultTemplateMenu(menuItems)) {
                menuItems = [];
                window.menuItems = menuItems;
            }
            if (storedMenuIsTemplate) {
                try { await idb.clear('cafe_menu'); } catch (_) {}
            }
        }
    } else if (isExplicitDemoMode) {
        // Strictly Demo Mode: keep 4-item demo menu in-memory ONLY (never persist to IDB where it could leak into a real shop login)
        menuItems = [...defaultMenu];
        window.menuItems = menuItems;
    } else {
        menuItems = [];
        window.menuItems = menuItems;
    }

    const storedCats = await idb.get('cafe_categories');
    if (storedCats && Array.isArray(storedCats) && storedCats.length > 0) {
        menuCategories = storedCats;
        window.menuCategories = menuCategories;
    } else if (isAuth) {
        let sessionCats = null;
        try {
            const raw = localStorage.getItem('billnaw_shop_session');
            if (raw) {
                const s = JSON.parse(raw);
                if (Array.isArray(s?.shop?.categories) && s.shop.categories.length > 0) sessionCats = s.shop.categories;
            }
        } catch(e) {}
        if (sessionCats) {
            menuCategories = sessionCats;
            window.menuCategories = menuCategories;
            await idb.set('cafe_categories', menuCategories);
        } else if (!Array.isArray(menuCategories) || menuCategories.length === 0) {
            menuCategories = ["All"];
            window.menuCategories = menuCategories;
        }
    } else {
        menuCategories = ["All", "Snacks", "Beverages", "Main Course"];
        window.menuCategories = menuCategories;
        await idb.set('cafe_categories', menuCategories);
    }
    const storedHistory = await idb.get('cafe_history');
    if (storedHistory && Array.isArray(storedHistory)) {
        orderHistory = storedHistory;
        window.orderHistory = orderHistory;
    }
    const storedExpenses = await idb.get('cafe_expenses');
    if (storedExpenses && Array.isArray(storedExpenses)) {
        dailyExpenses = storedExpenses;
        window.dailyExpenses = dailyExpenses;
    } else {
        dailyExpenses = [];
        window.dailyExpenses = dailyExpenses;
        await idb.set('cafe_expenses', dailyExpenses);
    }
    await pruneClientTransactionalCache(10);
    const storedTables = await idb.get('cafe_tables');
    if (storedTables && typeof storedTables === 'object') {
        tablesInfo = storedTables;
        window.tablesInfo = tablesInfo;
    }
    for (let i = 1; i <= (shopProfile.tableCount || 10); i++) {
        if (!tablesInfo[i]) {
            tablesInfo[i] = { items: [], status: 'empty', savedTime: null, lastReminder: null };
        }
    }
    if (tablesInfo && typeof tablesInfo === 'object' && typeof _computeTableSyncHash === 'function') {
        for (const [tId, tbl] of Object.entries(tablesInfo)) {
            if (!tbl || typeof tbl !== 'object') continue;
            _lastPersistedTableState[tId] = {
                hasItems: Array.isArray(tbl.items) && tbl.items.length > 0,
                status: tbl.status || '',
                hash: _computeTableSyncHash(tbl)
            };
        }
    }
    const storedCustomers = await idb.get('cafe_customers');
    if (storedCustomers && Array.isArray(storedCustomers)) {
        customersList = storedCustomers;
        window.customersList = customersList;
    }
    const deletedStaffSet = new Set((typeof getDeletedStaffIds === 'function' ? getDeletedStaffIds() : []).map(String));
    const activeCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (shopProfile?.storeCode || null);
    const activeEmail = String(shopProfile?.ownerEmail || shopProfile?.email || '').toLowerCase().trim();
    const isAbhijitActive = _isLegacyQuarantineTenant(activeCode, activeEmail);
    const BAPI_QUARANTINE_IDS = new Set(['1793965135000', '1793965355981', '1794229462515', '1794307359978', '1794308489640', '1794308708078', '1794308990021', '1794309081290', '1794310972228']);

    const storedStaff = await idb.get('cafe_staff');
    let loadedFromCache = false;
    if (storedStaff && Array.isArray(storedStaff) && storedStaff.length > 0) {
        const cleanStored = storedStaff.filter(s => {
            if (!s || !s.id) return false;
            const sId = String(s.id);
            if (deletedStaffSet.has(sId)) return false;
            if (isAbhijitActive && BAPI_QUARANTINE_IDS.has(sId)) return false;
            return true;
        });
        if (cleanStored.length > 0) {
            staffList = cleanStored;
            window.staffList = staffList;
            loadedFromCache = true;
            if (cleanStored.length !== storedStaff.length) {
                await idb.set('cafe_staff', staffList);
            }
            try { localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList)); } catch(e) {}
        } else {
            try { await idb.del('cafe_staff'); } catch(e) {}
            try { localStorage.removeItem('billnaw_store_staff'); } catch(e) {}
        }
    }

    if (!loadedFromCache) {
        let recoveredStaff = null;
        try {
            const raw = localStorage.getItem('billnaw_store_staff');
            if (raw) {
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed) && parsed.length > 0) {
                    recoveredStaff = parsed.filter(s => {
                        if (!s || !s.id) return false;
                        const sId = String(s.id);
                        if (deletedStaffSet.has(sId)) return false;
                        if (isAbhijitActive && BAPI_QUARANTINE_IDS.has(sId)) return false;
                        return true;
                    });
                }
            }
        } catch(e) {}

        if (Array.isArray(recoveredStaff) && recoveredStaff.length > 0) {
            staffList = recoveredStaff;
            window.staffList = staffList;
            await idb.set('cafe_staff', staffList);
        } else {
            const isAuthStaffBoot = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
            const defaultAdminEntry = {
                id: 1,
                name: "Admin",
                role: "Admin",
                phone: "9876543210",
                mustChangePin: false,
                status: "Active",
                joinedDate: getLocalISODate()
            };
            if (!isAuthStaffBoot) {
                defaultAdminEntry.pin_salt = "0123456789abcdef0123456789abcdef";
                defaultAdminEntry.pin_hash = "8c0a1dd483dbd4deda3d166eda111798c0c306fe281f07bd7468751b04afb742";
                defaultAdminEntry.pinSalt = "0123456789abcdef0123456789abcdef";
                defaultAdminEntry.pinHash = "8c0a1dd483dbd4deda3d166eda111798c0c306fe281f07bd7468751b04afb742";
            }
            staffList = [defaultAdminEntry];
            window.staffList = staffList;
            await idb.set('cafe_staff', staffList);
            try { localStorage.setItem('billnaw_store_staff', JSON.stringify(staffList)); } catch(e) {}
        }
    }

    // Cost-Optimized Boot Reconcile: Only push local state on reload if an offline queue actually exists.
    // Otherwise let startBackgroundSync() pull authoritative cloud state first without wasted boot writes!
    if (typeof dispatchBackendStoreSync === 'function') {
        const currentStoreCode = (typeof getActiveStoreIdentifier === 'function') ? getActiveStoreIdentifier() : (shopProfile?.storeCode || null);
        const qBoot = (typeof readOfflineSyncQueueMap === 'function') ? readOfflineSyncQueueMap() : {};
        const hasPendingOfflineBootQueue = Boolean(
            currentStoreCode &&
            qBoot &&
            Object.keys(qBoot).some(k => String(qBoot[k]?.storeCode || k).trim().toUpperCase() === String(currentStoreCode).trim().toUpperCase())
        );
        if (currentStoreCode && hasPendingOfflineBootQueue) {
            const bootSyncPayload = {
                storeCode: currentStoreCode
            };
            dispatchBackendStoreSync(bootSyncPayload, true);
        }
    }

    if (typeof startBackgroundSync === 'function') {
        startBackgroundSync();
    }
}
window.initDatabase = initDatabase;

async function migrateLegacyStaffPinStorage() {
    if (!Array.isArray(staffList) || staffList.length === 0) return;
    let mutated = false;
    for (const staff of staffList) {
        if (staff.pin) {
            const cleanPin = String(staff.pin).trim();
            const salt = staff.pin_salt || staff.pinSalt || (typeof generatePinSalt === 'function' ? generatePinSalt() : '0123456789abcdef0123456789abcdef');
            const hash = (typeof hashPin === 'function') ? await hashPin(cleanPin, salt) : '';
            staff.pin_salt = salt;
            staff.pin_hash = hash;
            staff.pinSalt = salt;
            staff.pinHash = hash;
            delete staff.pin;
            if (staff.mustChangePin === undefined) {
                staff.mustChangePin = false;
            }
            mutated = true;
        }
    }
    if (mutated) {
        if (typeof saveToLocal === 'function') saveToLocal();
        if (typeof idb !== 'undefined' && idb.set) {
            idb.set('cafe_staff', staffList).catch(() => {});
        }
        if (typeof persistStaffToFirestore === 'function') {
            persistStaffToFirestore();
        }
    }
}
window.migrateLegacyStaffPinStorage = migrateLegacyStaffPinStorage;

function getStoreActiveDeviceCount() {
    try {
        if (Array.isArray(window.authorizedDevices) && window.authorizedDevices.length > 0) {
            return window.authorizedDevices.length;
        }
        const cached = JSON.parse(localStorage.getItem('billnaw_authorized_devices') || '[]');
        if (Array.isArray(cached) && cached.length > 0) return cached.length;
    } catch (e) {}
    return 1;
}
window.getStoreActiveDeviceCount = getStoreActiveDeviceCount;

function initStaffSystem() {
    const isAuthStaffInit = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated');
    const buildFallbackAdmin = () => {
        const entry = {
            id: 1,
            name: "Admin",
            role: "Admin",
            phone: "9876543210",
            mustChangePin: false,
            status: "Active",
            joinedDate: getLocalISODate()
        };
        if (!isAuthStaffInit) {
            entry.pin_salt = "0123456789abcdef0123456789abcdef";
            entry.pin_hash = "8c0a1dd483dbd4deda3d166eda111798c0c306fe281f07bd7468751b04afb742";
            entry.pinSalt = "0123456789abcdef0123456789abcdef";
            entry.pinHash = "8c0a1dd483dbd4deda3d166eda111798c0c306fe281f07bd7468751b04afb742";
        }
        return entry;
    };
    if (!staffList || staffList.length === 0) {
        staffList = [buildFallbackAdmin()];
        window.staffList = staffList;
    }

    // Ensure at least one Admin member exists so terminal is never locked out
    if (!staffList.some(s => s.role === 'Admin')) {
        staffList.unshift(buildFallbackAdmin());
        window.staffList = staffList;
    }

    migrateLegacyStaffPinStorage();

    // Restore active staff from localStorage if present
    let restoredFromSavedStaff = false;
    try {
        const savedStaffRaw = localStorage.getItem('billnaw_active_staff');
        if (savedStaffRaw) {
            const savedStaff = JSON.parse(savedStaffRaw);
            const hasSavedId = savedStaff && savedStaff.id !== undefined && savedStaff.id !== null && String(savedStaff.id).trim() !== '';
            const found = hasSavedId
                ? staffList.find(s => s && s.id !== undefined && s.id !== null && String(s.id) === String(savedStaff.id))
                : null;
            const inactiveStatuses = new Set(['inactive', 'suspended', 'disabled', 'revoked']);
            if (found && !inactiveStatuses.has(String(found.status || '').trim().toLowerCase())) {
                currentStaff = found;
                selectedLoginStaffId = found.id;
                restoredFromSavedStaff = true;
            } else if (hasSavedId && savedStaff.role && !inactiveStatuses.has(String(savedStaff.status || '').trim().toLowerCase())) {
                // Offline update fallback: if IDB cafe_staff was wiped and only seeded default Admin exists,
                // preserve the verified saved staff identity/role (never escalate Floor Server to Admin!).
                const onlyDefaultAdminSeeded = staffList.length <= 1 && staffList[0] && String(staffList[0].id) === '1' && staffList[0].role === 'Admin';
                if (onlyDefaultAdminSeeded) {
                    currentStaff = savedStaff;
                    selectedLoginStaffId = savedStaff.id;
                    restoredFromSavedStaff = true;
                }
            }
        }
    } catch(e) {}

    const isTerminalLockedStored = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true');
    const isDemoBootMode = (typeof window !== 'undefined' && window.IS_DEMO_MODE === true) ||
        (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'demo');
    if (typeof window !== 'undefined') window._isDefaultBootStaffFallback = false;
    if (!restoredFromSavedStaff) {
        if (isTerminalLockedStored) {
            currentStaff = null;
            if (typeof window !== 'undefined') window.isTerminalLocked = true;
        } else {
            currentStaff = staffList[0];
            selectedLoginStaffId = staffList[0].id;
            if (!isDemoBootMode && typeof window !== 'undefined') {
                window._isDefaultBootStaffFallback = true;
            }
        }
    }
    window.currentStaff = currentStaff;
    if (currentStaff && typeof cacheStaffAccessProfile === 'function') {
        try { cacheStaffAccessProfile(currentStaff); } catch (_) {}
    }
    if (typeof updateStaffTopbarDisplay === 'function') updateStaffTopbarDisplay();
    if (typeof applyStationProfileRestrictions === 'function') applyStationProfileRestrictions();
    if (typeof enforcePermissions === 'function') enforcePermissions();
    if (typeof renderLoginStaffPicker === 'function') renderLoginStaffPicker();

    // Check terminal lock persistence & 24-hour shift session persistence
    // Strictly suppress PIN overlay if store is unauthenticated or if a higher-priority auth/sync/upgrade overlay is active
    try {
        const isAuthStoreNow = (typeof isStoreAuthenticated === 'function')
            ? isStoreAuthenticated()
            : Boolean(localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_auth_mode') === 'demo');
        const activeOverlayNow = (typeof window.getActiveAuthOverlay === 'function') ? window.getActiveAuthOverlay() : null;
        const skipLockOverlay = !isAuthStoreNow || Boolean(window._justCompletedV3CleanResync) ||
            ['shopAuthModal', 'cloudSyncOverlay', 'staffProfileSelector', 'appUpdateInstallOverlay', 'devicePairingOverlay'].includes(activeOverlayNow);

        const isLocked = localStorage.getItem('billnaw_terminal_locked') === 'true';
        const isAuthorized = localStorage.getItem('billnaw_device_status') === 'AUTHORIZED';
        const isExpired = (typeof checkDeviceAuthExpiration === 'function') ? checkDeviceAuthExpiration() : false;

        const lastPinVerification = localStorage.getItem('billnaw_pin_verified_at');
        const is24hShiftValid = Boolean(lastPinVerification && (Date.now() - Number(lastPinVerification)) < (24 * 60 * 60 * 1000));

        const isRealAuthMode = localStorage.getItem('billnaw_auth_mode') === 'authenticated';
        const needsStaffPinVerification = isLocked || !is24hShiftValid || (isRealAuthMode && !restoredFromSavedStaff);
        if (!skipLockOverlay && !isExpired && isAuthorized && currentStaff) {
            if (needsStaffPinVerification) {
                // Multi-device or single-device: require profile & PIN selection if locked, 24h shift expired, or unverified boot fallback
                if (typeof showStaffProfileSelector === 'function' && isRealAuthMode) {
                    showStaffProfileSelector((shopProfile && shopProfile.name) || '');
                } else if (typeof lockTerminal === 'function' && typeof document !== 'undefined' && document.getElementById('loginOverlay')) {
                    lockTerminal(false);
                }
            } else {
                // Within 24-hour shift window with verified restored staff: remain smoothly unlocked without asking for PIN on reload
                if (typeof unlockTerminal === 'function') {
                    unlockTerminal(currentStaff, false, { preserveStaffToken: true });
                }
            }
        } else if (!skipLockOverlay && !isExpired && isRealAuthMode && (needsStaffPinVerification || !currentStaff)) {
            if (typeof showStaffProfileSelector === 'function') {
                showStaffProfileSelector((shopProfile && shopProfile.name) || '');
            } else if (typeof lockTerminal === 'function') {
                lockTerminal(false);
            }
        } else if (!skipLockOverlay && isLocked && typeof lockTerminal === 'function') {
            lockTerminal(false);
        }
    } catch(e) {}

    if (typeof start24hShiftMonitor === 'function') {
        start24hShiftMonitor();
    }
}
window.initStaffSystem = initStaffSystem;

function enforcePostCloudSyncStaffLock() {
    try {
        if (typeof window === 'undefined') return false;
        const isLocked = (typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_terminal_locked') === 'true') ||
            window.isTerminalLocked === true;
        const lastPin = typeof localStorage !== 'undefined' ? localStorage.getItem('billnaw_pin_verified_at') : null;
        const is24hShiftValid = Boolean(lastPin && (Date.now() - Number(lastPin)) < (24 * 60 * 60 * 1000));
        const noActiveStaff = !window.currentStaff;
        if (!(window._isDefaultBootStaffFallback === true || isLocked || !is24hShiftValid || noActiveStaff)) return false;
        const isAuthStoreNow = (typeof isStoreAuthenticated === 'function')
            ? isStoreAuthenticated()
            : Boolean(localStorage.getItem('billnaw_auth_token'));
        const isRealAuthMode = typeof localStorage !== 'undefined' && localStorage.getItem('billnaw_auth_mode') === 'authenticated';
        if (!isAuthStoreNow || !isRealAuthMode || window._justCompletedV3CleanResync) return false;

        const hasAuthLoginParam = Boolean(window.location && window.location.search && window.location.search.includes('auth=login'));
        if (hasAuthLoginParam) return false;

        const activeOverlayNow = (typeof window.getActiveAuthOverlay === 'function') ? window.getActiveAuthOverlay() : null;
        if (['shopAuthModal', 'cloudSyncOverlay', 'staffProfileSelector', 'loginOverlay', 'deviceRevokedOverlay', 'deviceLockedOverlay', 'subscriptionRevokedOverlay', 'devicePairingOverlay', 'appUpdateInstallOverlay'].includes(activeOverlayNow)) {
            return false;
        }
        const isExpired = (typeof checkDeviceAuthExpiration === 'function') ? checkDeviceAuthExpiration() : false;
        if (isExpired) return false;

        if (typeof showStaffProfileSelector === 'function') {
            window.isTerminalLocked = true;
            showStaffProfileSelector((typeof shopProfile !== 'undefined' && shopProfile && shopProfile.name) || '');
            return true;
        }
        if (typeof lockTerminal === 'function') {
            window.isTerminalLocked = true;
            lockTerminal(false);
            return true;
        }
        return false;
    } catch (_) {
        return false;
    }
}
if (typeof window !== 'undefined') window.enforcePostCloudSyncStaffLock = enforcePostCloudSyncStaffLock;

function start24hShiftMonitor() {
    if (typeof window === 'undefined') return;
    const checkShift = () => {
        const lastPin = localStorage.getItem('billnaw_pin_verified_at');
        if (lastPin && (Date.now() - Number(lastPin)) >= (24 * 60 * 60 * 1000)) {
            const isLocked = localStorage.getItem('billnaw_terminal_locked') === 'true';
            if (!isLocked && typeof lockTerminal === 'function') {
                console.info('[ShiftMonitor] 24-hour shift session expired. Prompting PIN lock.');
                lockTerminal(true);
            }
        }
    };
    setInterval(checkShift, 60000);
    if (typeof document !== 'undefined') {
        document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible') checkShift();
        });
    }
}
window.start24hShiftMonitor = start24hShiftMonitor;

function initFirestoreSync() {
    if (typeof isStoreAuthenticated === 'function' && isStoreAuthenticated()) {
        if (typeof initDevicePairingFlow === 'function') {
            initDevicePairingFlow();
        }
    }
    attachFirestoreListener();
}
window.initFirestoreSync = initFirestoreSync;

if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    document.addEventListener('DOMContentLoaded', () => {
        try {
            if (typeof setupTouchProtection === 'function') setupTouchProtection();
        } catch(e) {}
        try {
            const cachedDevicesStr = localStorage.getItem('billnaw_authorized_devices');
            if (cachedDevicesStr) {
                const cachedDevices = JSON.parse(cachedDevicesStr);
                if (Array.isArray(cachedDevices)) {
                    window.authorizedDevices = cachedDevices;
                    const myDevId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : (localStorage.getItem('billnaw_device_id') || localStorage.getItem('bongbhoj_device_id'));
                    const myRecord = cachedDevices.find(d => d.deviceId === myDevId || d.id === myDevId);
                    if (myRecord) {
                        window.currentDeviceRecord = myRecord;
                    }
                }
            }
        } catch (e) {}

        const isAuthStore = typeof isStoreAuthenticated === 'function' ? isStoreAuthenticated() : Boolean(localStorage.getItem('billnaw_auth_token') || localStorage.getItem('billnaw_auth_mode') === 'demo');

        if (!isAuthStore) {
            // Fresh device / unauthenticated: strictly suppress pairing QR and ensure shop login/signup is visible
            if (typeof hideDevicePairingOverlay === 'function') {
                hideDevicePairingOverlay();
            }
            if (typeof openShopAuthModal === 'function') {
                openShopAuthModal(true);
            }
        } else {
            const status = typeof getDeviceStatus === 'function' ? getDeviceStatus() : localStorage.getItem('billnaw_device_status');
            const isAuth = status === 'AUTHORIZED' && (typeof checkDeviceAuthExpiration !== 'function' || !checkDeviceAuthExpiration());

            if (isAuth) {
                if (typeof hideDevicePairingOverlay === 'function') {
                    hideDevicePairingOverlay();
                }
                if (typeof applyStationProfileRestrictions === 'function') {
                    applyStationProfileRestrictions();
                }
                const profile = typeof getStationProfile === 'function' ? getStationProfile() : (localStorage.getItem('billnaw_station_profile') || 'BILLING_COUNTER');
                const targetView = (typeof resolveInitialViewForStation === 'function')
                    ? resolveInitialViewForStation(profile)
                    : 'pos';
                if (typeof switchView === 'function') {
                    switchView(targetView);
                }
            } else {
                if (typeof initDevicePairingFlow === 'function') {
                    initDevicePairingFlow();
                }
                if (typeof applyStationProfileRestrictions === 'function') {
                    applyStationProfileRestrictions();
                }
            }
        }

        if (typeof initBackNavigationHandling === 'function') {
            initBackNavigationHandling();
        }
        if (typeof unlockAudioContextOnGesture === 'function') {
            unlockAudioContextOnGesture();
        }
    });
}

// ============================================================
// 📱 UNIFIED BACK-BUTTON & NAVIGATION HISTORY SYSTEM
// Prevents accidental app exits, dismisses topmost modals / drawers,
// and routes back through secondary view history.
// ============================================================
let _appNavHistory = ['pos'];
let _isNavigatingBack = false;
let _lastBackTapTime = 0;
let _backNavInitialized = false;

function ensureHistoryGuardState() {
    if (typeof window === 'undefined' || !window.history || typeof window.history.pushState !== 'function') return;
    try {
        window.history.pushState({ billnawGuard: true, timestamp: Date.now() }, document.title, window.location.href);
    } catch (_) {}
}
window.ensureHistoryGuardState = ensureHistoryGuardState;

function handleAppBackNavigation(event) {
    // 1. Layer 1: Check for open modals or popups via dismissTopModal
    if (typeof dismissTopModal === 'function') {
        const modalDismissed = dismissTopModal();
        if (modalDismissed) {
            ensureHistoryGuardState();
            return true;
        }
    }

    // 2. Layer 2: Check for open mobile cart drawer
    const cartDrawer = document.getElementById('cartDrawer');
    if (cartDrawer && cartDrawer.classList.contains('open')) {
        if (typeof toggleCartDrawer === 'function') {
            toggleCartDrawer();
        } else {
            cartDrawer.classList.remove('open');
            const overlay = document.getElementById('cartDrawerOverlay');
            if (overlay) overlay.classList.remove('show');
        }
        ensureHistoryGuardState();
        return true;
    }

    // 3. Layer 3: Check for secondary tab/view
    const activeView = document.querySelector('.view.active, .tab-content.active');
    const currentTab = activeView ? activeView.id : 'pos';

    if (currentTab !== 'pos') {
        _isNavigatingBack = true;
        window._isNavigatingBack = true;
        try {
            if (Array.isArray(window._appNavHistory) && window._appNavHistory.length > 1) {
                window._appNavHistory.pop(); // remove current tab
                const prevTab = window._appNavHistory[window._appNavHistory.length - 1] || 'pos';
                if (typeof switchTabDirect === 'function') {
                    switchTabDirect(prevTab);
                }
            } else {
                if (typeof switchTabDirect === 'function') {
                    switchTabDirect('pos');
                }
                window._appNavHistory = ['pos'];
            }
        } finally {
            _isNavigatingBack = false;
            window._isNavigatingBack = false;
        }
        ensureHistoryGuardState();
        return true;
    }

    // 4. Layer 4: Accidental Exit Protection on root POS view (Double-back to exit)
    const now = Date.now();
    if (_lastBackTapTime && (now - _lastBackTapTime < 2000)) {
        // Confirmed second tap within 2 seconds: permit app exit
        if (window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App && typeof window.Capacitor.Plugins.App.exitApp === 'function') {
            window.Capacitor.Plugins.App.exitApp();
            return false;
        }
        // In browser / PWA: let back navigation proceed to previous URL/history
        try {
            window.history.go(-1);
        } catch (_) {}
        return false;
    } else {
        _lastBackTapTime = now;
        window._lastBackTapTime = now;
        if (typeof showToast === 'function') {
            showToast('Press back again to exit Billnaw POS', 'info');
        }
        ensureHistoryGuardState();
        return true;
    }
}
window.handleAppBackNavigation = handleAppBackNavigation;

function initBackNavigationHandling() {
    if (_backNavInitialized) return;
    _backNavInitialized = true;
    window._backNavInitialized = true;
    window._appNavHistory = ['pos'];
    window._lastBackTapTime = 0;
    window._isNavigatingBack = false;

    // Seed browser history stack so hardware/gesture back triggers popstate instead of immediately closing window
    if (typeof window !== 'undefined' && window.history && typeof window.history.pushState === 'function') {
        try {
            window.history.replaceState({ billnawGuard: true, initial: true }, document.title, window.location.href);
            window.history.pushState({ billnawGuard: true, active: true }, document.title, window.location.href);
        } catch (_) {}

        window.addEventListener('popstate', (e) => {
            handleAppBackNavigation(e);
        });
    }

    // Android Native / Capacitor Back Button Integration
    if (typeof window !== 'undefined' && window.Capacitor && window.Capacitor.Plugins && window.Capacitor.Plugins.App && typeof window.Capacitor.Plugins.App.addListener === 'function') {
        try {
            window.Capacitor.Plugins.App.addListener('backButton', () => {
                handleAppBackNavigation();
            });
        } catch (_) {}
    }
}
window.initBackNavigationHandling = initBackNavigationHandling;

