import { initializeApp } from "https://www.gstatic.com/firebasejs/12.9.0/firebase-app.js";
import { 
    getFirestore, 
    initializeFirestore,
    persistentLocalCache,
    persistentMultipleTabManager,
    enableIndexedDbPersistence,
    doc, 
    collection, 
    onSnapshot, 
    setDoc, 
    updateDoc, 
    deleteDoc, 
    getDoc, 
    getDocs, 
    query,
    where,
    orderBy,
    limit,
    startAfter,
    writeBatch, 
    serverTimestamp,
    runTransaction
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-firestore.js";
import { 
    getAuth, 
    setPersistence,
    browserLocalPersistence,
    signInWithCustomToken, 
    onAuthStateChanged, 
    signOut 
} from "https://www.gstatic.com/firebasejs/12.9.0/firebase-auth.js";

// Fetch runtime config securely from backend endpoint
async function initFirebaseFromBackend() {
    let firebaseConfig = {
        apiKey: "AIzaSyCha9cL9MOmOZjweNd9ZXCX9V5sDh-RlAU",
        authDomain: "abhi-pro-cafe-pos.firebaseapp.com",
        projectId: "abhi-pro-cafe-pos",
        storageBucket: "abhi-pro-cafe-pos.firebasestorage.app",
        messagingSenderId: "323985422709",
        appId: "1:323985422709:web:700b77f1a0ff4dc723bb3c"
    };
    let firestoreDbId = "ai-studio-billnawcafepos-3ac17879-08c8-4e15-9a3d-a965f7d92fda";

    try {
        const res = await fetch('/api/config/client');
        if (res.ok) {
            const serverConfig = await res.json();
            if (serverConfig.projectId) {
                firebaseConfig = {
                    apiKey: serverConfig.apiKey || firebaseConfig.apiKey,
                    authDomain: serverConfig.authDomain || firebaseConfig.authDomain,
                    projectId: serverConfig.projectId,
                    storageBucket: serverConfig.storageBucket || firebaseConfig.storageBucket,
                    messagingSenderId: serverConfig.messagingSenderId || firebaseConfig.messagingSenderId,
                    appId: serverConfig.appId || firebaseConfig.appId
                };
            }
            if (serverConfig.firestoreDatabaseId) {
                firestoreDbId = serverConfig.firestoreDatabaseId;
            }
        }
    } catch (cfgErr) {
        console.warn("Using bundled config fallback:", cfgErr);
    }

    const app = initializeApp(firebaseConfig);
    let db;
    let isIndexedDbPersistenceActive = false;
    try {
        db = initializeFirestore(app, {
            localCache: persistentLocalCache({
                tabManager: persistentMultipleTabManager()
            }),
            experimentalAutoDetectLongPolling: true,
            useFetchStreams: false
        }, firestoreDbId);
        isIndexedDbPersistenceActive = true;
        console.log("⚡ [Firestore] Initialized with persistent multi-tab IndexedDB cache:", firestoreDbId);
    } catch (e) {
        try {
            db = initializeFirestore(app, {
                experimentalAutoDetectLongPolling: true,
                useFetchStreams: false
            }, firestoreDbId);
            try {
                if (typeof enableIndexedDbPersistence === 'function') {
                    enableIndexedDbPersistence(db).then(() => {
                        isIndexedDbPersistenceActive = true;
                        console.log("⚡ [Firestore] IndexedDB legacy persistence active");
                    }).catch(pErr => {
                        console.warn("[Firestore] IndexedDB persistence warning:", pErr.message || pErr);
                    });
                }
            } catch(pErr) {}
            console.log("Firestore initialized with custom db & auto-detect long-polling:", firestoreDbId);
        } catch (e2) {
            try {
                db = getFirestore(app, firestoreDbId);
                console.log("Firestore initialized with custom db (fallback):", firestoreDbId);
            } catch (e3) {
                console.warn("Falling back to default firestore database:", e3);
                db = getFirestore(app);
            }
        }
    }

    let auth = null;
    let isAuthPersistenceActive = false;
    try {
        auth = getAuth(app);
        if (auth && typeof setPersistence === 'function' && browserLocalPersistence) {
            setPersistence(auth, browserLocalPersistence).then(() => {
                isAuthPersistenceActive = true;
                console.log("⚡ [Auth] Persistent session locked with browserLocalPersistence");
            }).catch(pErr => {
                console.warn("[Auth] browserLocalPersistence warning:", pErr.message || pErr);
            });
        }
        console.log("Firebase Auth client initialized successfully");
    } catch (authErr) {
        console.warn("Firebase Auth initialization error, running in local fallback:", authErr);
    }

    window.isIndexedDbPersistenceActive = isIndexedDbPersistenceActive;
    window.isAuthPersistenceActive = isAuthPersistenceActive;
    window.browserLocalPersistence = browserLocalPersistence;
    window.persistentLocalCache = persistentLocalCache;
    window.persistentMultipleTabManager = persistentMultipleTabManager;
    window.enableIndexedDbPersistence = enableIndexedDbPersistence;

    window.firebaseApp = app;
    window.auth = auth;
    window.firebaseAuth = auth;
    window.firebaseSignInWithCustomToken = signInWithCustomToken;
    window.firebaseSignOut = signOut;
    window.firebaseOnAuthStateChanged = onAuthStateChanged;

    function isGoogleFirebaseCustomToken(token) {
        if (!token || typeof token !== 'string') return false;
        const parts = token.split('.');
        if (parts.length !== 3) return false;
        try {
            const header = JSON.parse(atob(parts[0].replace(/-/g, '+').replace(/_/g, '/')));
            return header && header.alg === 'RS256';
        } catch (e) {
            return false;
        }
    }
    window.isGoogleFirebaseCustomToken = isGoogleFirebaseCustomToken;

    let _firebaseTokenHydrationInFlight = null;
    let _firebaseTokenHydrationLastAttemptAt = 0;
    let _firebaseTokenBackoffMs = 5000;
    let _firebaseTokenBackoffUntil = 0;
    let _firebaseTokenRefreshTimer = null;
    function clearFirebaseTokenRefreshTimer() {
        if (_firebaseTokenRefreshTimer) {
            clearTimeout(_firebaseTokenRefreshTimer);
            _firebaseTokenRefreshTimer = null;
        }
    }
    window.clearFirebaseTokenRefreshTimer = clearFirebaseTokenRefreshTimer;
    function _recordFirebaseTokenBackoff() {
        _firebaseTokenBackoffUntil = Date.now() + _firebaseTokenBackoffMs;
        _firebaseTokenBackoffMs = Math.min(_firebaseTokenBackoffMs * 2, 1800000); // up to 30m cap
    }
    function scheduleFirebaseTokenRefresh() {
        clearFirebaseTokenRefreshTimer();
        _firebaseTokenRefreshTimer = setTimeout(() => {
            _firebaseTokenRefreshTimer = null;
            hydrateFirebaseAuthSessionFromBackend(true).catch(() => false);
        }, 50 * 60 * 1000);
        if (typeof _firebaseTokenRefreshTimer?.unref === 'function') {
            _firebaseTokenRefreshTimer.unref();
        }
    }
    async function hydrateFirebaseAuthSessionFromBackend(force = false) {
        if (!auth || typeof signInWithCustomToken !== 'function') return false;
        if (window._billnawLoggingOut) {
            clearFirebaseTokenRefreshTimer();
            return false;
        }
        if (auth.currentUser && !force) {
            scheduleFirebaseTokenRefresh();
            return true;
        }
        if (!force && Date.now() < _firebaseTokenBackoffUntil) return false;
        if (_firebaseTokenHydrationInFlight) return _firebaseTokenHydrationInFlight;
        const nowMs = Date.now();
        if (!force && (nowMs - _firebaseTokenHydrationLastAttemptAt) < 15000) return false;

        const activeToken = localStorage.getItem('billnaw_auth_token') || sessionStorage.getItem('billnaw_auth_token');
        const currentAuthMode = localStorage.getItem('billnaw_auth_mode');
        if (!activeToken || currentAuthMode === 'demo') return false;

        _firebaseTokenHydrationLastAttemptAt = nowMs;
        _firebaseTokenHydrationInFlight = (async () => {
            try {
                const requestStoreCode = localStorage.getItem('billnaw_store_code') || sessionStorage.getItem('billnaw_store_code') || '';
                const headers = { 'Authorization': `Bearer ${activeToken}` };
                if (requestStoreCode) headers['x-store-code'] = requestStoreCode;
                const res = await fetch('/api/auth/firebase-token', { method: 'GET', headers });
                if (!res || !res.ok) {
                    _recordFirebaseTokenBackoff();
                    return false;
                }
                const data = await res.json();
                if (data && data.firebaseAuthReady === false) {
                    _recordFirebaseTokenBackoff();
                    return false;
                }
                const currentStoreAfterFetch = localStorage.getItem('billnaw_store_code') || sessionStorage.getItem('billnaw_store_code') || '';
                if (requestStoreCode && currentStoreAfterFetch && currentStoreAfterFetch !== requestStoreCode) {
                    return false;
                }
                if (window._billnawLoggingOut || !(localStorage.getItem('billnaw_auth_token') || sessionStorage.getItem('billnaw_auth_token'))) {
                    clearFirebaseTokenRefreshTimer();
                    return false;
                }
                if (data && data.firebaseAuthReady && data.customToken && isGoogleFirebaseCustomToken(data.customToken)) {
                    await signInWithCustomToken(auth, data.customToken);
                    _firebaseTokenBackoffMs = 5000;
                    _firebaseTokenBackoffUntil = 0;
                    scheduleFirebaseTokenRefresh();
                    return true;
                }
            } catch (err) {
                _recordFirebaseTokenBackoff();
                console.warn('[Firebase Auth] RS256 custom token sign-in skipped:', err?.code || err?.message || err);
            } finally {
                _firebaseTokenHydrationInFlight = null;
            }
            return false;
        })();
        return _firebaseTokenHydrationInFlight;
    }
    window.hydrateFirebaseAuthSessionFromBackend = hydrateFirebaseAuthSessionFromBackend;
    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('online', () => {
            if (auth && !auth.currentUser && !window._billnawLoggingOut) {
                hydrateFirebaseAuthSessionFromBackend(true).catch(() => {});
            }
        });
    }

    if (auth && typeof onAuthStateChanged === 'function') {
        try {
            onAuthStateChanged(auth, (user) => {
                if (user) {
                    console.log("⚡ Firebase Auth: Active session for", user.email || user.uid);
                    window.currentAuthUser = user;
                    _firebaseTokenBackoffMs = 5000;
                    _firebaseTokenBackoffUntil = 0;
                    scheduleFirebaseTokenRefresh();
                    if (typeof updateCloudStoreTopbar === 'function') {
                        updateCloudStoreTopbar(user.email, true);
                    }
                    if (typeof updateShopAuthUI === 'function') {
                        updateShopAuthUI();
                    }
                    const activeStoreCode = localStorage.getItem('billnaw_store_code') || sessionStorage.getItem('billnaw_store_code') || ('SHOP-' + (user.uid || '').slice(0, 6).toUpperCase());
                    if (typeof attachFirestoreListener === 'function') {
                        attachFirestoreListener(activeStoreCode);
                    }
                } else {
                    console.log("⚡ Firebase Auth: Unauthenticated / Local session check");
                    window.currentAuthUser = null;
                    const currentAuthMode = localStorage.getItem('billnaw_auth_mode');
                    const activeToken = localStorage.getItem('billnaw_auth_token') || sessionStorage.getItem('billnaw_auth_token');
                    const isExplicitDemo = currentAuthMode === 'demo';

                    if (typeof updateCloudStoreTopbar === 'function') {
                        updateCloudStoreTopbar(null, false, isExplicitDemo ? 'demo' : (currentAuthMode || 'unauthenticated'));
                    }
                    if (typeof updateShopAuthUI === 'function') {
                        updateShopAuthUI();
                    }

                    // Auto-upgrade existing authenticated shop sessions to live RS256 Firebase SDK auth
                    if (activeToken && !isExplicitDemo) {
                        hydrateFirebaseAuthSessionFromBackend().catch(() => {});
                    }

                    // Strict Auth Gate: No silent fallback into Demo/Guest mode
                    if (!activeToken && !isExplicitDemo) {
                        if (typeof openShopAuthModal === 'function') {
                            openShopAuthModal();
                        }
                    }
                }
            });
        } catch (listenerErr) {
            console.warn("onAuthStateChanged setup warning:", listenerErr);
        }
    }

    function deepCleanFirestoreData(data) {
        if (data === undefined) return undefined;
        if (data === null) return null;
        if (typeof data !== 'object') return data;
        if (data instanceof Date) return data;
        if (Array.isArray(data)) {
            return data
                .map(item => deepCleanFirestoreData(item))
                .filter(item => item !== undefined);
        }
        const clean = {};
        for (const key of Object.keys(data)) {
            const val = data[key];
            if (val !== undefined) {
                const cleanedVal = deepCleanFirestoreData(val);
                if (cleanedVal !== undefined) {
                    clean[key] = cleanedVal;
                }
            }
        }
        return clean;
    }
    window.deepCleanFirestoreData = deepCleanFirestoreData;

    window.firestoreDB = db;
    window.firestoreDoc = doc;
    window.firestoreCollection = collection;
    window.firestoreOnSnapshot = onSnapshot;
    window.firestoreSetDoc = (ref, data, options) => {
        const sanitized = deepCleanFirestoreData(data);
        return options ? setDoc(ref, sanitized, options) : setDoc(ref, sanitized);
    };
    window.firestoreUpdateDoc = (ref, data, ...rest) => {
        const sanitized = deepCleanFirestoreData(data);
        return updateDoc(ref, sanitized, ...rest);
    };
    window.firestoreDeleteDoc = deleteDoc;
    window.firestoreGetDoc = getDoc;
    window.firestoreGetDocs = getDocs;
    window.firestoreWriteBatch = writeBatch;
    window.firestoreRunTransaction = runTransaction;
    window.firestoreServerTimestamp = serverTimestamp;
    window.firestoreQuery = query;
    window.firestoreWhere = where;
    window.firestoreOrderBy = orderBy;
    window.firestoreLimit = limit;
    window.firestoreStartAfter = startAfter;
    window.firestoreDatabaseId = firestoreDbId;
    window.initializeFirestore = initializeFirestore;
    window.getFirestore = getFirestore;

    // Legacy compatibility
    window.firebaseDB = db;
    window.dispatchEvent(new Event('firebaseLoaded'));
}

initFirebaseFromBackend();
