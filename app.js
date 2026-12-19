// --- GLOBALA VARIABLER (Anpassade för Firebase) ---
let db_users = [];
let db_challenges = defaultChallenges.map(ch => ({
    ...ch,
    isFirst: Boolean(ch.isFirst),
    _key: ch.id
}));
let db_challengesInFirebase = false;
let db_firstClaims = {};
let db_feed = [];
let feedWriteBlocked = false;
let currentUser = null;
let initialLoadDone = false;
let toastTimer = null;
let authMode = "login";
let deferredInstallPrompt = null;
let hideCompleted = false;
let hasConnectedOnce = false;

const positiveTiers = [1, 2, 3, 5, 10];
const SESSION_KEY = "current_session";
const INSTALL_DISMISSED_KEY = "install_banner_dismissed";
const HIDE_COMPLETED_KEY = "hide_completed_challenges";
const DEFAULT_SHARE_URL = "https://hugo99-code.github.io/poangjakt/";
const FEED_DISPLAY_LIMIT = 10;

// Firebase-konfiguration
const firebaseConfig = {
    apiKey: "AIzaSyBU3nCXEjnHGU-gl76NUEHyXeqG-gwRrgc",
    authDomain: "jukola-poangjakt-2026.firebaseapp.com",
    databaseURL: "https://jukola-poangjakt-2026-default-rtdb.europe-west1.firebasedatabase.app/",
    projectId: "jukola-poangjakt-2026",
    storageBucket: "jukola-poangjakt-2026.firebasestorage.app",
    messagingSenderId: "106416764516",
    appId: "1:106416764516:web:45cc663051ba6431029171"
};

firebase.initializeApp(firebaseConfig);
const database = firebase.database();

// --- SERVICE WORKER-REGISTRERING ---
if ("serviceWorker" in navigator && (location.protocol === "https:" || location.protocol === "http:")) {
    window.addEventListener("load", () => {
        navigator.serviceWorker.register("./sw.js").catch((err) => {
            console.warn("Kunde inte registrera service worker:", err);
        });
    });
}

// --- HJÄLPFUNKTIONER FÖR DATA & NYCKLAR ---
function makeUserKey(username) {
    return encodeURIComponent(username.trim().toLowerCase()).replace(/\./g, "%2E");
}

function getShareUrl() {
    if (
        (location.protocol === "https:" || location.protocol === "http:") &&
        location.hostname !== "localhost" &&
        location.hostname !== "127.0.0.1"
    ) {
        const cleanPath = location.pathname.replace(/index\.html$/i, "");
        return location.origin + cleanPath;
    }
    return DEFAULT_SHARE_URL;
}

function parseCompleted(raw) {
    if (!raw) return [];
    if (Array.isArray(raw)) {
        return Array.from(new Set(raw.filter(id => typeof id === "string" && id.length > 0)));
    }
    if (typeof raw === "object") {
        const result = new Set();
        Object.entries(raw).forEach(([key, val]) => {
            if (val === true) {
                result.add(key);
            } else if (typeof val === "string" && val.length > 0) {
                result.add(val);
            }
        });
        return Array.from(result);
    }
    return [];
}

function completedArrayToMap(ids) {
    const map = {};
    ids.forEach(id => {
        if (id) map[id] = true;
    });
    return map;
}

function normalizeUsers(rawUsers) {
    if (!rawUsers || typeof rawUsers !== "object") return [];
    const users = [];
    Object.entries(rawUsers).forEach(([key, u]) => {
        if (!u || typeof u !== "object" || typeof u.username !== "string") return;
        users.push({
            _key: key,
            username: u.username,
            password: typeof u.password === "string" ? u.password : undefined,
            passwordHash: typeof u.passwordHash === "string" ? u.passwordHash : undefined,
            passwordSalt: typeof u.passwordSalt === "string" ? u.passwordSalt : undefined,
            isAdmin: Boolean(u.isAdmin),
            completed: parseCompleted(u.completed),
            _completedWasArray: Array.isArray(u.completed)
        });
    });
    return users;
}

function normalizeChallenges(rawChallenges) {
    if (!rawChallenges || typeof rawChallenges !== "object") {
        return defaultChallenges.map(ch => ({
            ...ch,
            isFirst: Boolean(ch.isFirst),
            _key: ch.id
        }));
    }
    const list = [];
    Object.entries(rawChallenges).forEach(([key, ch]) => {
        if (!ch || typeof ch !== "object" || typeof ch.id !== "string" || typeof ch.text !== "string") return;
        list.push({
            _key: key,
            id: ch.id,
            points: Number(ch.points) || 0,
            text: ch.text,
            isFirst: Boolean(ch.isFirst)
        });
    });
    return list;
}

function normalizeFeed(rawFeed) {
    if (!rawFeed || typeof rawFeed !== "object") return [];
    const items = [];
    Object.entries(rawFeed).forEach(([key, item]) => {
        if (!item || typeof item !== "object" || typeof item.username !== "string") return;
        items.push({
            _key: key,
            type: typeof item.type === "string" ? item.type : "challenge",
            username: item.username,
            challengeId: typeof item.challengeId === "string" ? item.challengeId : "",
            challengeText: typeof item.challengeText === "string" ? item.challengeText : "",
            points: Number(item.points) || 0,
            isFirst: Boolean(item.isFirst),
            timestamp: Number(item.timestamp) || 0
        });
    });
    items.sort((a, b) => b.timestamp - a.timestamp);
    return items;
}

function getFirstClaimOwner(challengeId) {
    const claim = db_firstClaims[challengeId];
    if (claim && typeof claim.username === "string") {
        const stillExists = db_users.find(u => u._key === claim.userKey || u.username === claim.username);
        if (stillExists) {
            return { userKey: stillExists._key, username: stillExists.username };
        }
    }
    const legacyOwner = db_users.find(u => (u.completed || []).includes(challengeId));
    if (legacyOwner) {
        return { userKey: legacyOwner._key, username: legacyOwner.username };
    }
    return null;
}

function calculateUserScore(user) {
    const completedSet = new Set(user.completed || []);
    let score = 0;
    db_challenges.forEach(ch => {
        if (completedSet.has(ch.id)) {
            score += ch.points;
        }
    });
    return score;
}

function sortChallenges(list) {
    const getGroupWeight = (ch) => {
        if (ch.points < 0 && !ch.isFirst) return 3; // Minus sist
        if (ch.isFirst) return 2;                   // Först till kvarn i mitten
        return 1;                                   // Vanliga först
    };

    return [...list].sort((a, b) => {
        const weightA = getGroupWeight(a);
        const weightB = getGroupWeight(b);
        if (weightA !== weightB) return weightA - weightB;

        if (a.points !== b.points) {
            return weightA === 3 ? b.points - a.points : a.points - b.points;
        }
        return a.text.localeCompare(b.text, "sv");
    });
}

function formatRelativeTime(timestamp, now = Date.now()) {
    if (!timestamp) return "nyss";
    const diffSec = Math.max(0, Math.floor((now - timestamp) / 1000));
    if (diffSec < 60) return "just nu";
    const diffMin = Math.floor(diffSec / 60);
    if (diffMin < 60) return `${diffMin} min sedan`;
    const diffHours = Math.floor(diffMin / 60);
    if (diffHours < 24) return `${diffHours} tim sedan`;
    const diffDays = Math.floor(diffHours / 24);
    if (diffDays === 1) return "igår";
    return `${diffDays} dagar sedan`;
}

// --- LÖSENORDSHASHNING (PBKDF2 med ren JS SHA-256 fallback) ---
function bytesToHex(bytes) {
    return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function generateSalt() {
    const bytes = new Uint8Array(16);
    if (window.crypto && window.crypto.getRandomValues) {
        window.crypto.getRandomValues(bytes);
    } else {
        for (let i = 0; i < bytes.length; i++) {
            bytes[i] = Math.floor(Math.random() * 256);
        }
    }
    return bytesToHex(bytes);
}

// Kompakt ren JS SHA-256 som reserv om sidan öppnas i osäker kontext (t.ex. file://)
function sha256Fallback(str) {
    const utf8 = new TextEncoder().encode(str);
    const bitLen = utf8.length * 8;
    const withOne = new Uint8Array(utf8.length + 1);
    withOne.set(utf8);
    withOne[utf8.length] = 0x80;
    let padLen = (64 - ((withOne.length + 8) % 64)) % 64;
    const padded = new Uint8Array(withOne.length + padLen + 8);
    padded.set(withOne);
    const view = new DataView(padded.buffer);
    view.setUint32(padded.length - 8, Math.floor(bitLen / 0x100000000), false);
    view.setUint32(padded.length - 4, bitLen >>> 0, false);

    const k = [
        0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
        0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
        0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
        0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
        0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
        0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
        0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
        0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2
    ];
    let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
    let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
    const rotr = (x, n) => (x >>> n) | (x << (32 - n));
    const w = new Uint32Array(64);

    for (let offset = 0; offset < padded.length; offset += 64) {
        for (let i = 0; i < 16; i++) w[i] = view.getUint32(offset + i * 4, false);
        for (let i = 16; i < 64; i++) {
            const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
            const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
            w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
        }
        let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
        for (let i = 0; i < 64; i++) {
            const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
            const ch = (e & f) ^ (~e & g);
            const t1 = (h + S1 + ch + k[i] + w[i]) >>> 0;
            const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
            const maj = (a & b) ^ (a & c) ^ (b & c);
            const t2 = (S0 + maj) >>> 0;
            h = g; g = f; f = e; e = (d + t1) >>> 0;
            d = c; c = b; b = a; a = (t1 + t2) >>> 0;
        }
        h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
        h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
    }

    const out = new Uint8Array(32);
    const outView = new DataView(out.buffer);
    [h0, h1, h2, h3, h4, h5, h6, h7].forEach((val, idx) => outView.setUint32(idx * 4, val, false));
    return bytesToHex(out);
}

async function hashPassword(password, salt, forceAlgo = null) {
    const usePbkdf2 = forceAlgo === "pbkdf2" || (!forceAlgo && Boolean(window.crypto && window.crypto.subtle));
    if (usePbkdf2 && window.crypto && window.crypto.subtle) {
        const enc = new TextEncoder();
        const keyMaterial = await window.crypto.subtle.importKey(
            "raw",
            enc.encode(password),
            "PBKDF2",
            false,
            ["deriveBits"]
        );
        const derived = await window.crypto.subtle.deriveBits(
            {
                name: "PBKDF2",
                salt: enc.encode(salt),
                iterations: 100000,
                hash: "SHA-256"
            },
            keyMaterial,
            256
        );
        return "pbkdf2$" + bytesToHex(new Uint8Array(derived));
    }

    let hash = salt + ":" + password;
    for (let i = 0; i < 1000; i++) {
        hash = sha256Fallback(hash + ":" + salt);
    }
    return "sha256$" + hash;
}

async function verifyPassword(password, user) {
    if (user.passwordHash && user.passwordSalt) {
        if (user.passwordHash.startsWith("pbkdf2$")) {
            if (!(window.crypto && window.crypto.subtle)) {
                return false;
            }
            const computed = await hashPassword(password, user.passwordSalt, "pbkdf2");
            return computed === user.passwordHash;
        }
        if (user.passwordHash.startsWith("sha256$")) {
            const computed = await hashPassword(password, user.passwordSalt, "sha256");
            return computed === user.passwordHash;
        }
        return false;
    }
    if (typeof user.password === "string") {
        return user.password === password;
    }
    return false;
}

// --- TOAST-NOTISER ---
function showToast(message, isError = false) {
    const toast = document.getElementById("toast");
    if (!toast) return;
    toast.textContent = message;
    toast.classList.toggle("toast-error", isError);
    toast.classList.add("visible");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => {
        toast.classList.remove("visible");
    }, 3000);
}

// --- INSTALLERA SOM APP-BANNER ---
function isStandaloneApp() {
    return (
        (window.matchMedia && window.matchMedia("(display-mode: standalone)").matches) ||
        window.navigator.standalone === true
    );
}

function isIosDevice() {
    const ua = navigator.userAgent || "";
    const isStandardIos = /iPad|iPhone|iPod/.test(ua);
    const isIpadOs = navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1;
    return isStandardIos || isIpadOs;
}

function initInstallBanner() {
    const banner = document.getElementById("install-banner");
    const bannerText = document.getElementById("install-banner-text");
    const installBtn = document.getElementById("install-banner-btn");
    const closeBtn = document.getElementById("install-banner-close");
    if (!banner || !bannerText || !installBtn || !closeBtn) return;

    if (isStandaloneApp() || localStorage.getItem(INSTALL_DISMISSED_KEY) === "1") {
        banner.classList.add("hidden");
        return;
    }

    if (isIosDevice()) {
        bannerText.textContent = "På iPhone/iPad: tryck på Dela-knappen i Safari och välj \"Lägg till på hemskärmen\".";
    } else {
        bannerText.textContent = "Lägg till Poängjakt på startskärmen för snabb åtkomst och appkänsla.";
    }
    banner.classList.remove("hidden");

    window.addEventListener("beforeinstallprompt", (e) => {
        e.preventDefault();
        deferredInstallPrompt = e;
        if (localStorage.getItem(INSTALL_DISMISSED_KEY) === "1" || isStandaloneApp()) return;
        bannerText.textContent = "Installera Poängjakt direkt på mobilen med ett tryck.";
        installBtn.classList.remove("hidden");
        banner.classList.remove("hidden");
    });

    installBtn.addEventListener("click", async () => {
        if (!deferredInstallPrompt) return;
        deferredInstallPrompt.prompt();
        const choice = await deferredInstallPrompt.userChoice;
        deferredInstallPrompt = null;
        if (choice && choice.outcome === "accepted") {
            banner.classList.add("hidden");
        }
    });

    window.addEventListener("appinstalled", () => {
        banner.classList.add("hidden");
        showToast("Poängjakt har installerats som app!");
    });

    closeBtn.addEventListener("click", () => {
        banner.classList.add("hidden");
        localStorage.setItem(INSTALL_DISMISSED_KEY, "1");
    });
}

// --- OFFLINE-INDIKATOR ---
function setOfflineBannerVisible(isOffline) {
    const banner = document.getElementById("offline-banner");
    if (!banner) return;
    banner.classList.toggle("hidden", !isOffline);
}

function initConnectionMonitor() {
    if (navigator.onLine === false) {
        setOfflineBannerVisible(true);
    }

    window.addEventListener("offline", () => setOfflineBannerVisible(true));
    window.addEventListener("online", () => {
        if (hasConnectedOnce) setOfflineBannerVisible(false);
    });

    database.ref(".info/connected").on("value", (snap) => {
        const connected = snap.val() === true;
        if (connected) {
            hasConnectedOnce = true;
            setOfflineBannerVisible(false);
        } else if (hasConnectedOnce || navigator.onLine === false) {
            setOfflineBannerVisible(true);
        }
    });
}

// --- FIREBASE ANSLUTNING & REALTIDSLYSSNARE ---
firebase.auth().signInAnonymously().catch((error) => {
    console.error("Kunde inte upprätta säker anslutning:", error);
    showToast("Kunde inte ansluta till servern. Kontrollera din uppkoppling.", true);
});

firebase.auth().onAuthStateChanged((user) => {
    if (!user) return;

    database.ref("jukola_data").on("value", (snapshot) => {
        const data = snapshot.val() || {};

        db_users = normalizeUsers(data.users);
        db_challengesInFirebase = Boolean(data.challenges && Object.keys(data.challenges).length > 0);
        db_challenges = db_challengesInFirebase
            ? normalizeChallenges(data.challenges)
            : defaultChallenges.map(ch => ({ ...ch, isFirst: Boolean(ch.isFirst), _key: ch.id }));
        db_firstClaims = (data.firstClaims && typeof data.firstClaims === "object") ? data.firstClaims : {};
        db_feed = normalizeFeed(data.feed);

        // --- AUTOMATISK INLOGGNING VID START ---
        if (!initialLoadDone) {
            initialLoadDone = true;
            try {
                const rawSession = localStorage.getItem(SESSION_KEY);
                const savedSession = rawSession ? JSON.parse(rawSession) : null;
                if (savedSession && savedSession.username) {
                    const foundMe = db_users.find(u => u.username.toLowerCase() === savedSession.username.toLowerCase());
                    if (foundMe) {
                        currentUser = foundMe;
                        showGameView();
                    } else {
                        localStorage.removeItem(SESSION_KEY);
                    }
                }
            } catch (e) {
                localStorage.removeItem(SESSION_KEY);
            }
        } else if (currentUser) {
            const foundMe = db_users.find(u => u._key === currentUser._key || u.username === currentUser.username);
            if (foundMe) {
                currentUser = foundMe;
                updateWelcomeText();
            } else {
                logout();
                showToast("Ditt konto har tagits bort av admin.", true);
                return;
            }
        }

        renderLeaderboard();
        renderActivityFeed();

        if (currentUser) {
            renderAllAccordions(true);

            const searchDropdown = document.getElementById("search-results");
            const searchInput = document.getElementById("search-input");
            if (searchDropdown && searchDropdown.classList.contains("active") && searchInput) {
                renderSearch(searchInput.value);
            }
        }

        const adminView = document.getElementById("admin-view");
        if (adminView && !adminView.classList.contains("hidden")) {
            renderAdminUsers();
            renderAdminChallenges();
        }
    });
});

// --- NAVIGATION ---
function switchView(viewId) {
    if (viewId === "admin-view" && (!currentUser || !currentUser.isAdmin)) {
        return;
    }

    document.querySelectorAll(".view").forEach(v => v.classList.add("hidden"));
    const target = document.getElementById(viewId);
    if (target) target.classList.remove("hidden");

    if (viewId === "game-view") {
        renderAllAccordions(false);
        renderLeaderboard();
        renderActivityFeed();
    } else if (viewId === "admin-view") {
        renderAdminUsers();
        renderAdminChallenges();
    }
}

function updateWelcomeText() {
    const el = document.getElementById("welcome-text");
    if (!el || !currentUser) return;
    const score = calculateUserScore(currentUser);
    el.textContent = `Löpare: ${currentUser.username} (${score} p)`;
}

function showGameView() {
    localStorage.setItem(SESSION_KEY, JSON.stringify({ username: currentUser.username }));
    updateWelcomeText();

    const adminNavBtn = document.getElementById("admin-nav-btn");
    if (adminNavBtn) {
        adminNavBtn.classList.toggle("hidden", !currentUser.isAdmin);
    }

    document.getElementById("username-input").value = "";
    document.getElementById("password-input").value = "";
    document.getElementById("login-error").textContent = "";
    const quickRegBtn = document.getElementById("quick-register-btn");
    if (quickRegBtn) quickRegBtn.classList.add("hidden");
    switchView("game-view");
}

function logout() {
    localStorage.removeItem(SESSION_KEY);
    currentUser = null;
    setAuthMode("login");
    switchView("login-view");
}

// --- SMIDIGARE INLOGGNING & REGISTRERING ---
function setAuthMode(mode) {
    authMode = mode === "register" ? "register" : "login";

    const tabLogin = document.getElementById("tab-login");
    const tabRegister = document.getElementById("tab-register");
    const userInput = document.getElementById("username-input");
    const passInput = document.getElementById("password-input");
    const submitBtn = document.getElementById("auth-submit-btn");
    const errorText = document.getElementById("login-error");
    const quickRegBtn = document.getElementById("quick-register-btn");

    const isRegister = authMode === "register";

    if (tabLogin) {
        tabLogin.classList.toggle("active", !isRegister);
        tabLogin.setAttribute("aria-selected", String(!isRegister));
    }
    if (tabRegister) {
        tabRegister.classList.toggle("active", isRegister);
        tabRegister.setAttribute("aria-selected", String(isRegister));
    }
    if (userInput) {
        userInput.placeholder = isRegister ? "Förnamn + klubb (t.ex. Hugo OKS)" : "Användarnamn";
    }
    if (passInput) {
        passInput.placeholder = isRegister ? "Välj ett lösenord (minst 4 tecken)" : "Lösenord";
        passInput.autocomplete = isRegister ? "new-password" : "current-password";
    }
    if (submitBtn) {
        submitBtn.textContent = isRegister ? "Skapa konto" : "Logga in";
        submitBtn.classList.toggle("btn-secondary", isRegister);
    }
    if (errorText) errorText.textContent = "";
    if (quickRegBtn) quickRegBtn.classList.add("hidden");
}

async function handleAuth(type) {
    const userIn = document.getElementById("username-input").value.trim();
    const passIn = document.getElementById("password-input").value.trim();
    const errorText = document.getElementById("login-error");
    const quickRegBtn = document.getElementById("quick-register-btn");

    errorText.textContent = "";
    if (quickRegBtn) quickRegBtn.classList.add("hidden");

    if (!initialLoadDone) {
        errorText.textContent = "Ansluter till databasen, försök igen om ett ögonblick...";
        return;
    }

    if (!userIn || !passIn) {
        errorText.textContent = "Fyll i både namn och lösenord!";
        return;
    }

    if (userIn.length > 50) {
        errorText.textContent = "Användarnamnet får vara max 50 tecken.";
        return;
    }

    const existingUser = db_users.find(u => u.username.toLowerCase() === userIn.toLowerCase());

    if (type === "register") {
        if (passIn.length < 4) {
            errorText.textContent = "Lösenordet måste vara minst 4 tecken långt.";
            return;
        }
        if (existingUser) {
            errorText.textContent = "Namnet är redan taget! Byt till fliken \"Logga in\" om det är ditt konto.";
            return;
        }

        const userKey = makeUserKey(userIn);
        const salt = generateSalt();
        const passwordHash = await hashPassword(passIn, salt);
        const isFirstAdmin = userIn.toLowerCase() === "admin" && !db_users.some(u => u.isAdmin);

        const newUserPayload = {
            username: userIn,
            passwordHash,
            passwordSalt: salt,
            isAdmin: isFirstAdmin,
            completed: {}
        };

        try {
            const result = await database.ref(`jukola_data/users/${userKey}`).transaction((current) => {
                if (current) return;
                return newUserPayload;
            });

            if (!result.committed) {
                errorText.textContent = "Namnet är redan taget!";
                return;
            }

            currentUser = {
                _key: userKey,
                ...newUserPayload,
                completed: [],
                _completedWasArray: false
            };

            if (!isFirstAdmin) {
                pushFeedEvent({
                    type: "join",
                    username: userIn
                });
            }

            showGameView();
            showToast(`Välkommen, ${userIn}!`);
        } catch (err) {
            console.error("Fel vid registrering:", err);
            errorText.textContent = "Kunde inte skapa konto. Försök igen.";
        }
        return;
    }

    if (type === "login") {
        if (!existingUser) {
            errorText.textContent = `Hittade inget konto för "${userIn}". Ny här?`;
            if (quickRegBtn) {
                quickRegBtn.textContent = `Skapa konto som ${userIn} →`;
                quickRegBtn.classList.remove("hidden");
            }
            return;
        }

        const valid = await verifyPassword(passIn, existingUser);
        if (!valid) {
            errorText.textContent = "Fel lösenord! Kontrollera stavningen eller be en admin återställa det.";
            return;
        }

        if (!existingUser.passwordHash && existingUser.password) {
            const salt = generateSalt();
            const passwordHash = await hashPassword(passIn, salt);
            database.ref(`jukola_data/users/${existingUser._key}`).update({
                passwordHash,
                passwordSalt: salt,
                password: null
            }).catch(err => console.warn("Kunde inte uppgradera lösenordshash:", err));
        }

        currentUser = existingUser;
        showGameView();
    }
}

async function handleChangePassword() {
    const usernameIn = document.getElementById("reset-username-input").value.trim();
    const currentPassIn = document.getElementById("reset-current-password-input").value.trim();
    const newPasswordIn = document.getElementById("reset-password-input").value.trim();
    const messageText = document.getElementById("reset-message");

    messageText.className = "error-text";

    if (!initialLoadDone) {
        messageText.textContent = "Ansluter till databasen, försök igen om ett ögonblick...";
        return;
    }

    if (!usernameIn || !currentPassIn || !newPasswordIn) {
        messageText.textContent = "Fyll i användarnamn, nuvarande lösenord och nytt lösenord!";
        return;
    }

    if (newPasswordIn.length < 4) {
        messageText.textContent = "Det nya lösenordet måste vara minst 4 tecken långt.";
        return;
    }

    const targetUser = db_users.find(u => u.username.toLowerCase() === usernameIn.toLowerCase());
    if (!targetUser) {
        messageText.textContent = "Fel användarnamn eller nuvarande lösenord!";
        return;
    }

    const valid = await verifyPassword(currentPassIn, targetUser);
    if (!valid) {
        messageText.textContent = "Fel användarnamn eller nuvarande lösenord!";
        return;
    }

    const salt = generateSalt();
    const passwordHash = await hashPassword(newPasswordIn, salt);

    try {
        await database.ref(`jukola_data/users/${targetUser._key}`).update({
            passwordHash,
            passwordSalt: salt,
            password: null
        });

        messageText.className = "success-text";
        messageText.textContent = "Lösenordet har uppdaterats!";

        setTimeout(() => {
            document.getElementById("reset-username-input").value = "";
            document.getElementById("reset-current-password-input").value = "";
            document.getElementById("reset-password-input").value = "";
            messageText.textContent = "";
            switchView("login-view");
        }, 1200);
    } catch (err) {
        console.error("Fel vid lösenordsbyte:", err);
        messageText.textContent = "Kunde inte uppdatera lösenordet. Försök igen.";
    }
}

// --- LIVE-HÄNDELSELISTA (FEED) ---
function pushFeedEvent(eventPayload) {
    const payload = {
        ...eventPayload,
        timestamp: firebase.database.ServerValue.TIMESTAMP
    };
    database.ref("jukola_data/feed").push(payload)
        .then(() => {
            feedWriteBlocked = false;
        })
        .catch((err) => {
            console.warn("Kunde inte skriva till händelselistan:", err);
            if (err && (err.code === "PERMISSION_DENIED" || String(err.message || "").includes("PERMISSION_DENIED"))) {
                feedWriteBlocked = true;
                renderActivityFeed();
            }
        });
}

function removeFeedEventsForChallenge(username, challengeId) {
    const updates = {};
    let count = 0;
    db_feed.forEach(item => {
        if (
            item.type === "challenge" &&
            item.username.toLowerCase() === username.toLowerCase() &&
            item.challengeId === challengeId
        ) {
            updates[item._key] = null;
            count++;
        }
    });
    if (count === 0) return;
    database.ref("jukola_data/feed").update(updates).catch((err) => {
        console.warn("Kunde inte ta bort händelse från händelselistan:", err);
    });
}

function renderActivityFeed() {
    const container = document.getElementById("activity-feed");
    if (!container) return;

    const fragment = document.createDocumentFragment();
    const visibleItems = db_feed.slice(0, FEED_DISPLAY_LIMIT);

    if (visibleItems.length === 0) {
        const empty = document.createElement("div");
        empty.className = "feed-empty";
        empty.textContent = feedWriteBlocked
            ? "Händelselistan saknar skrivbehörighet i Firebase — uppdatera reglerna med database.rules.json."
            : "Inga händelser ännu — var först ut med en utmaning!";
        fragment.appendChild(empty);
        container.replaceChildren(fragment);
        return;
    }

    const now = Date.now();
    visibleItems.forEach(item => {
        const row = document.createElement("div");
        row.className = "feed-item";
        if (item.isFirst) row.classList.add("feed-item-first");
        else if (item.type === "challenge" && item.points < 0) row.classList.add("feed-item-minus");

        const body = document.createElement("div");
        body.className = "feed-body";

        const textLine = document.createElement("p");
        textLine.className = "feed-text";

        const nameBtn = document.createElement("button");
        nameBtn.type = "button";
        nameBtn.className = "feed-user-btn";
        nameBtn.textContent = item.username;
        nameBtn.addEventListener("click", () => openUserModal(item.username));
        textLine.appendChild(nameBtn);

        if (item.type === "join") {
            textLine.appendChild(document.createTextNode(" gick med i Poängjakt!"));
        } else if (item.isFirst) {
            textLine.appendChild(document.createTextNode(` tog Först till kvarn: "${item.challengeText}" `));
        } else if (item.points < 0) {
            textLine.appendChild(document.createTextNode(` åkte på "${item.challengeText}" `));
        } else {
            textLine.appendChild(document.createTextNode(` klarade "${item.challengeText}" `));
        }

        if (item.type === "challenge") {
            const ptsPill = document.createElement("span");
            ptsPill.className = item.points < 0 ? "feed-pts feed-pts-minus" : "feed-pts feed-pts-plus";
            ptsPill.textContent = item.points > 0 ? `+${item.points}p` : `${item.points}p`;
            textLine.appendChild(ptsPill);
        }

        const timeEl = document.createElement("span");
        timeEl.className = "feed-time";
        timeEl.textContent = formatRelativeTime(item.timestamp, now);

        body.appendChild(textLine);
        body.appendChild(timeEl);

        row.appendChild(body);
        fragment.appendChild(row);
    });

    container.replaceChildren(fragment);
}

// --- GRANULÄRA FIREBASE-SKRIVNINGAR ---
async function setUserChallengeCompleted(user, challengeId, isCompleted) {
    const completedRef = database.ref(`jukola_data/users/${user._key}/completed`);

    if (user._completedWasArray) {
        const nextSet = new Set(user.completed || []);
        if (isCompleted) {
            nextSet.add(challengeId);
        } else {
            nextSet.delete(challengeId);
        }
        const map = completedArrayToMap(Array.from(nextSet));
        await completedRef.set(Object.keys(map).length > 0 ? map : null);
        user._completedWasArray = false;
        return;
    }

    if (isCompleted) {
        await completedRef.child(challengeId).set(true);
    } else {
        await completedRef.child(challengeId).remove();
    }
}

async function toggleChallenge(id) {
    if (!currentUser) return;

    const user = db_users.find(u => u._key === currentUser._key) || currentUser;
    const ch = db_challenges.find(c => c.id === id);
    const isAlreadyDone = (user.completed || []).includes(id);

    try {
        if (ch && ch.isFirst) {
            const claimRef = database.ref(`jukola_data/firstClaims/${id}`);

            if (!isAlreadyDone) {
                const existingOwner = getFirstClaimOwner(id);
                if (existingOwner && existingOwner.userKey !== user._key) {
                    showToast(`För sent! Utmaningen är redan tagen av ${existingOwner.username}.`, true);
                    renderAllAccordions(true);
                    return;
                }

                const result = await claimRef.transaction((current) => {
                    if (current && current.userKey !== user._key) {
                        return;
                    }
                    return { userKey: user._key, username: user.username };
                });

                if (!result.committed) {
                    const winner = result.snapshot.val()?.username || "någon annan";
                    showToast(`För sent! Utmaningen togs precis av ${winner}.`, true);
                    renderAllAccordions(true);
                    return;
                }

                await setUserChallengeCompleted(user, id, true);
                if (!user.isAdmin) {
                    pushFeedEvent({
                        type: "challenge",
                        username: user.username,
                        challengeId: ch.id,
                        challengeText: ch.text,
                        points: ch.points,
                        isFirst: true
                    });
                }
            } else {
                await claimRef.transaction((current) => {
                    if (current && current.userKey === user._key) {
                        return null;
                    }
                    return current;
                });
                await setUserChallengeCompleted(user, id, false);
                if (!user.isAdmin) {
                    removeFeedEventsForChallenge(user.username, id);
                }
            }
            return;
        }

        await setUserChallengeCompleted(user, id, !isAlreadyDone);
        if (!isAlreadyDone && ch && !user.isAdmin) {
            pushFeedEvent({
                type: "challenge",
                username: user.username,
                challengeId: ch.id,
                challengeText: ch.text,
                points: ch.points,
                isFirst: false
            });
        } else if (isAlreadyDone && !user.isAdmin) {
            removeFeedEventsForChallenge(user.username, id);
        }
    } catch (err) {
        console.error("Kunde inte spara ändring:", err);
        showToast("Kunde inte spara ändringen. Kontrollera uppkopplingen.", true);
        renderAllAccordions(true);
    }
}

// --- SÄKER DOM-RENDERING ---
function createAccordionSummary(title, doneCount, totalCount) {
    const summary = document.createElement("summary");

    const titleSpan = document.createElement("span");
    titleSpan.textContent = title;

    const badgeSpan = document.createElement("span");
    badgeSpan.className = "badge-count";
    badgeSpan.textContent = `${doneCount}/${totalCount}`;

    summary.appendChild(titleSpan);
    summary.appendChild(badgeSpan);
    return summary;
}

function createChallengeItem(ch, options = {}) {
    const {
        isChecked = false,
        isDisabled = false,
        isTakenByOther = false,
        prefixText = "",
        prefixClass = "",
        extraClass = ""
    } = options;

    const itemDiv = document.createElement("div");
    itemDiv.className = "challenge-item";
    if (extraClass) itemDiv.classList.add(extraClass);
    if (isTakenByOther) itemDiv.classList.add("taken");

    const label = document.createElement("label");

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.checked = isChecked;
    checkbox.disabled = isDisabled;
    checkbox.addEventListener("change", () => toggleChallenge(ch.id));

    const textSpan = document.createElement("span");
    if (prefixText) {
        const prefixEl = document.createElement("strong");
        if (prefixClass) prefixEl.className = prefixClass;
        prefixEl.textContent = prefixText + " ";
        textSpan.appendChild(prefixEl);
    }
    textSpan.appendChild(document.createTextNode(ch.text));

    label.appendChild(checkbox);
    label.appendChild(textSpan);
    itemDiv.appendChild(label);
    return itemDiv;
}

function renderAllAccordions(keepOpen = false) {
    const container = document.getElementById("accordion-container");
    if (!container || !currentUser) return;

    const openTiers = [];
    if (keepOpen) {
        container.querySelectorAll("details[open]").forEach(details => {
            openTiers.push(details.getAttribute("data-tier"));
        });
    }

    const fragment = document.createDocumentFragment();
    const myCompleted = new Set(currentUser.completed || []);

    // 1. Positiva poängnivåer
    positiveTiers.forEach(tier => {
        const tierChallenges = db_challenges
            .filter(ch => ch.points === tier && !ch.isFirst)
            .sort((a, b) => a.text.localeCompare(b.text, "sv"));
        if (tierChallenges.length === 0) return;

        const details = document.createElement("details");
        details.setAttribute("data-tier", String(tier));
        if (openTiers.includes(String(tier))) details.open = true;

        const doneInTier = tierChallenges.filter(ch => myCompleted.has(ch.id)).length;
        details.appendChild(createAccordionSummary(`${tier} Poäng`, doneInTier, tierChallenges.length));

        const listDiv = document.createElement("div");
        listDiv.className = "challenge-list";

        const visibleChallenges = hideCompleted
            ? tierChallenges.filter(ch => !myCompleted.has(ch.id))
            : tierChallenges;

        if (visibleChallenges.length === 0) {
            const doneMsg = document.createElement("div");
            doneMsg.className = "tier-all-done";
            doneMsg.textContent = "Alla utmaningar i denna kategori är avklarade!";
            listDiv.appendChild(doneMsg);
        } else {
            visibleChallenges.forEach(ch => {
                listDiv.appendChild(createChallengeItem(ch, {
                    isChecked: myCompleted.has(ch.id)
                }));
            });
        }

        details.appendChild(listDiv);
        fragment.appendChild(details);
    });

    // 2. Först till kvarn
    const firstChallenges = db_challenges
        .filter(ch => ch.isFirst === true)
        .sort((a, b) => (a.points !== b.points ? a.points - b.points : a.text.localeCompare(b.text, "sv")));

    if (firstChallenges.length > 0) {
        const details = document.createElement("details");
        details.className = "first-accordion";
        details.setAttribute("data-tier", "first");
        if (openTiers.includes("first")) details.open = true;

        const doneFirst = firstChallenges.filter(ch => myCompleted.has(ch.id)).length;
        details.appendChild(createAccordionSummary("Först till kvarn", doneFirst, firstChallenges.length));

        const listDiv = document.createElement("div");
        listDiv.className = "challenge-list";

        const visibleFirst = hideCompleted
            ? firstChallenges.filter(ch => !myCompleted.has(ch.id) && !getFirstClaimOwner(ch.id))
            : firstChallenges;

        if (visibleFirst.length === 0) {
            const doneMsg = document.createElement("div");
            doneMsg.className = "tier-all-done";
            doneMsg.textContent = "Inga lediga först till kvarn-utmaningar kvar!";
            listDiv.appendChild(doneMsg);
        } else {
            visibleFirst.forEach(ch => {
                const owner = getFirstClaimOwner(ch.id);
                const isMine = myCompleted.has(ch.id) || (owner && owner.userKey === currentUser._key);
                const isTakenByOther = Boolean(owner && owner.userKey !== currentUser._key);

                const prefixText = isTakenByOther
                    ? `❌ [Tagen av ${owner.username}]`
                    : `[${ch.points}p]`;

                listDiv.appendChild(createChallengeItem(ch, {
                    isChecked: isMine,
                    isDisabled: isTakenByOther,
                    isTakenByOther,
                    prefixText,
                    prefixClass: "points-label"
                }));
            });
        }

        details.appendChild(listDiv);
        fragment.appendChild(details);
    }

    // 3. Minuspoäng
    const minusChallenges = db_challenges
        .filter(ch => ch.points < 0 && !ch.isFirst)
        .sort((a, b) => (b.points !== a.points ? b.points - a.points : a.text.localeCompare(b.text, "sv")));

    if (minusChallenges.length > 0) {
        const details = document.createElement("details");
        details.className = "minus-accordion";
        details.setAttribute("data-tier", "minus");
        if (openTiers.includes("minus")) details.open = true;

        const doneMinus = minusChallenges.filter(ch => myCompleted.has(ch.id)).length;
        details.appendChild(createAccordionSummary("Minuspoäng", doneMinus, minusChallenges.length));

        const listDiv = document.createElement("div");
        listDiv.className = "challenge-list";

        const visibleMinus = hideCompleted
            ? minusChallenges.filter(ch => !myCompleted.has(ch.id))
            : minusChallenges;

        if (visibleMinus.length === 0) {
            const doneMsg = document.createElement("div");
            doneMsg.className = "tier-all-done";
            doneMsg.textContent = "Alla minuspoäng är redan ikryssade!";
            listDiv.appendChild(doneMsg);
        } else {
            visibleMinus.forEach(ch => {
                listDiv.appendChild(createChallengeItem(ch, {
                    isChecked: myCompleted.has(ch.id),
                    prefixText: `[${ch.points}p]`,
                    prefixClass: "minus-badge"
                }));
            });
        }

        details.appendChild(listDiv);
        fragment.appendChild(details);
    }

    container.replaceChildren(fragment);
}

function getRankedScoreboard() {
    const sorted = db_users
        .filter(user => !user.isAdmin)
        .map(user => ({
            name: user.username,
            points: calculateUserScore(user)
        }))
        .sort((a, b) => (b.points !== a.points ? b.points - a.points : a.name.localeCompare(b.name, "sv")));

    let currentPosition = 1;
    let previousPoints = null;

    return sorted.map((player, index) => {
        if (player.points !== previousPoints) {
            currentPosition = index + 1;
        }
        previousPoints = player.points;
        return { ...player, position: currentPosition };
    });
}

function renderLeaderboard() {
    const board = document.getElementById("leaderboard-body");
    if (!board) return;

    const scoreboard = getRankedScoreboard();
    const fragment = document.createDocumentFragment();
    const myNameLower = currentUser && !currentUser.isAdmin ? currentUser.username.toLowerCase() : null;

    scoreboard.forEach(player => {
        const tr = document.createElement("tr");
        if (myNameLower && player.name.toLowerCase() === myNameLower) {
            tr.className = "leaderboard-me";
        }

        const posTd = document.createElement("td");
        posTd.className = "rank-cell";
        if (player.position <= 3) {
            const badge = document.createElement("span");
            const medalClass = player.position === 1 ? "gold-medal" : player.position === 2 ? "silver-medal" : "bronze-medal";
            badge.className = `rank-badge ${medalClass}`;
            badge.textContent = String(player.position);
            posTd.appendChild(badge);
        } else {
            posTd.textContent = String(player.position);
        }

        const nameTd = document.createElement("td");
        const nameBtn = document.createElement("button");
        nameBtn.type = "button";
        nameBtn.className = "leaderboard-name-btn";
        nameBtn.textContent = player.name;
        nameBtn.addEventListener("click", () => openUserModal(player.name));
        nameTd.appendChild(nameBtn);

        const pointsTd = document.createElement("td");
        const strongPts = document.createElement("strong");
        strongPts.textContent = `${player.points} p`;
        pointsTd.appendChild(strongPts);

        tr.appendChild(posTd);
        tr.appendChild(nameTd);
        tr.appendChild(pointsTd);
        fragment.appendChild(tr);
    });

    board.replaceChildren(fragment);
}

// --- SÖKFUNKTION ---
function matchesSearchQuery(text, rawQuery) {
    const trimmed = rawQuery.trim();
    if (!trimmed) return true;

    const lowerText = text.toLowerCase();
    const lowerTerm = trimmed.toLowerCase();
    const hasLeadingSpace = /^\s/.test(rawQuery);
    const hasTrailingSpace = /\s$/.test(rawQuery);

    if (!hasLeadingSpace && !hasTrailingSpace) {
        return lowerText.includes(lowerTerm);
    }

    const escaped = lowerTerm
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&")
        .replace(/\s+/g, "\\s+");
    const startBoundary = "(?:^|[^\\p{L}\\p{N}])";
    const endBoundary = hasTrailingSpace ? "(?=$|[^\\p{L}\\p{N}])" : "";
    const regex = new RegExp(startBoundary + escaped + endBoundary, "u");
    return regex.test(lowerText);
}

function renderSearch(query) {
    const searchDropdown = document.getElementById("search-results");
    if (!searchDropdown || !currentUser) return;

    const filtered = sortChallenges(
        db_challenges.filter(ch => matchesSearchQuery(ch.text, query))
    );

    const fragment = document.createDocumentFragment();

    if (filtered.length === 0) {
        const emptyDiv = document.createElement("div");
        emptyDiv.className = "search-item search-empty";
        emptyDiv.textContent = `Inga utmaningar matchar "${query}"`;
        fragment.appendChild(emptyDiv);
        searchDropdown.replaceChildren(fragment);
        searchDropdown.classList.add("active");
        return;
    }

    const myCompleted = new Set(currentUser.completed || []);

    filtered.forEach(ch => {
        const isMine = myCompleted.has(ch.id);
        let isDisabled = false;
        let isTakenByOther = false;
        let prefixText = ch.points < 0 ? `[${ch.points}p]` : `[+${ch.points}p]`;
        let prefixClass = ch.points < 0 ? "search-badge-minus" : "search-badge-plus";

        if (ch.isFirst) {
            const owner = getFirstClaimOwner(ch.id);
            if (owner && owner.userKey !== currentUser._key) {
                isDisabled = true;
                isTakenByOther = true;
                prefixText = `❌ [Tagen av ${owner.username}]`;
                prefixClass = "points-label";
            } else {
                prefixText = `[FTK ${ch.points}p]`;
            }
        }

        fragment.appendChild(createChallengeItem(ch, {
            isChecked: isMine,
            isDisabled,
            isTakenByOther,
            prefixText,
            prefixClass,
            extraClass: "search-item"
        }));
    });

    searchDropdown.replaceChildren(fragment);
    searchDropdown.classList.add("active");
}

// --- ADMIN-FUNKTIONER ---
async function seedChallengesMap(challengesList) {
    const map = {};
    challengesList.forEach(ch => {
        map[ch.id] = {
            id: ch.id,
            points: ch.points,
            text: ch.text,
            isFirst: Boolean(ch.isFirst)
        };
    });
    await database.ref("jukola_data/challenges").set(map);
}

async function addChallengeFromAdmin() {
    if (!currentUser || !currentUser.isAdmin) return;

    const textInput = document.getElementById("new-ch-text");
    const pointsInput = document.getElementById("new-ch-points");
    const firstInput = document.getElementById("new-ch-first");

    const textIn = textInput.value.trim();
    const pointsIn = parseInt(pointsInput.value, 10);
    const isFirstIn = Boolean(firstInput && firstInput.checked);

    if (!textIn) return;
    if (textIn.length > 200) {
        showToast("Utmaningstexten får vara max 200 tecken.", true);
        return;
    }

    const newCh = {
        id: "ch_" + Date.now(),
        points: pointsIn,
        text: textIn,
        isFirst: isFirstIn
    };

    try {
        if (!db_challengesInFirebase) {
            await seedChallengesMap([...db_challenges, newCh]);
        } else {
            await database.ref(`jukola_data/challenges/${newCh.id}`).set(newCh);
        }

        textInput.value = "";
        if (firstInput) firstInput.checked = false;
        showToast("Utmaning tillagd för alla löpare!");
    } catch (err) {
        console.error("Kunde inte lägga till utmaning:", err);
        showToast("Kunde inte spara utmaningen. Försök igen.", true);
    }
}

async function editChallenge(ch) {
    if (!currentUser || !currentUser.isAdmin) return;

    const nextTextRaw = prompt("Ändra utmaningstext:", ch.text);
    if (nextTextRaw === null) return;
    const nextText = nextTextRaw.trim();
    if (!nextText) {
        showToast("Utmaningstexten får inte vara tom.", true);
        return;
    }
    if (nextText.length > 200) {
        showToast("Utmaningstexten får vara max 200 tecken.", true);
        return;
    }

    const nextPointsRaw = prompt("Ändra poängvärde (t.ex. 1, 2, 3, 5, 10 eller -1 till -10):", String(ch.points));
    if (nextPointsRaw === null) return;
    const nextPoints = parseInt(nextPointsRaw.trim(), 10);
    if (Number.isNaN(nextPoints)) {
        showToast("Ogiltigt poängvärde.", true);
        return;
    }

    try {
        if (!db_challengesInFirebase) {
            const updatedList = db_challenges.map(c => (
                c.id === ch.id ? { ...c, text: nextText, points: nextPoints } : c
            ));
            await seedChallengesMap(updatedList);
        } else {
            await database.ref(`jukola_data/challenges/${ch._key}`).update({
                text: nextText,
                points: nextPoints
            });
        }
        showToast("Utmaningen har uppdaterats!");
    } catch (err) {
        console.error("Kunde inte uppdatera utmaning:", err);
        showToast("Kunde inte uppdatera utmaningen.", true);
    }
}

async function deleteChallenge(ch) {
    if (!currentUser || !currentUser.isAdmin) return;

    const safeCheck = confirm(`Är du säker på att du vill ta bort utmaningen "${ch.text}"?`);
    if (!safeCheck) return;

    try {
        if (!db_challengesInFirebase) {
            await seedChallengesMap(db_challenges.filter(c => c.id !== ch.id));
        } else {
            const updates = {};
            updates[`challenges/${ch._key}`] = null;
            if (ch.isFirst) {
                updates[`firstClaims/${ch.id}`] = null;
            }
            await database.ref("jukola_data").update(updates);
        }
        showToast("Utmaning borttagen.");
    } catch (err) {
        console.error("Kunde inte ta bort utmaning:", err);
        showToast("Kunde inte ta bort utmaningen.", true);
    }
}

async function adminResetUserPassword(user) {
    if (!currentUser || !currentUser.isAdmin || user.isAdmin) return;

    const newPass = prompt(`Skriv ett nytt tillfälligt lösenord för "${user.username}" (minst 4 tecken):`);
    if (newPass === null) return;

    const trimmed = newPass.trim();
    if (trimmed.length < 4) {
        showToast("Lösenordet måste vara minst 4 tecken långt.", true);
        return;
    }

    try {
        const salt = generateSalt();
        const passwordHash = await hashPassword(trimmed, salt);
        await database.ref(`jukola_data/users/${user._key}`).update({
            passwordHash,
            passwordSalt: salt,
            password: null
        });
        showToast(`Lösenordet för ${user.username} har återställts.`);
    } catch (err) {
        console.error("Kunde inte återställa lösenord:", err);
        showToast("Kunde inte återställa lösenordet.", true);
    }
}

async function deleteUser(user) {
    if (!currentUser || !currentUser.isAdmin || user.isAdmin) return;

    const safeCheck = confirm(`Är du helt säker på att du vill radera löparen "${user.username}" och alla deras poäng?`);
    if (!safeCheck) return;

    try {
        const updates = {};
        updates[`users/${user._key}`] = null;

        Object.entries(db_firstClaims).forEach(([chId, claim]) => {
            if (claim && (claim.userKey === user._key || claim.username === user.username)) {
                updates[`firstClaims/${chId}`] = null;
            }
        });

        await database.ref("jukola_data").update(updates);
        showToast(`Löparen "${user.username}" har raderats.`);
    } catch (err) {
        console.error("Kunde inte radera användare:", err);
        showToast("Kunde inte radera löparen.", true);
    }
}

async function copyFinalResults() {
    if (!currentUser || !currentUser.isAdmin) return;

    const scoreboard = getRankedScoreboard();
    if (scoreboard.length === 0) {
        showToast("Inga tävlande på topplistan ännu.", true);
        return;
    }

    const lines = ["Poängjakt – Slutresultat"];
    scoreboard.forEach(player => {
        lines.push(`${player.position}. ${player.name} – ${player.points} p`);
    });
    await copyTextToClipboard(lines.join("\n"), "Slutresultat kopierat!");
}

async function clearActivityFeed() {
    if (!currentUser || !currentUser.isAdmin) return;

    const safeCheck = confirm("Är du säker på att du vill rensa hela händelselistan?");
    if (!safeCheck) return;

    try {
        await database.ref("jukola_data/feed").remove();
        showToast("Händelselistan har rensats.");
    } catch (err) {
        console.error("Kunde inte rensa händelselistan:", err);
        showToast("Kunde inte rensa händelselistan. Kontrollera Firebase-reglerna.", true);
    }
}

function renderAdminUsers() {
    const board = document.getElementById("admin-users-body");
    if (!board) return;

    const fragment = document.createDocumentFragment();

    db_users.forEach(user => {
        const tr = document.createElement("tr");

        const nameTd = document.createElement("td");
        nameTd.textContent = user.username;

        const roleTd = document.createElement("td");
        const roleSpan = document.createElement("span");
        roleSpan.className = user.isAdmin ? "role-badge role-admin" : "role-badge role-runner";
        roleSpan.textContent = user.isAdmin ? "Admin" : "Tävlande";
        roleTd.appendChild(roleSpan);

        const actionsTd = document.createElement("td");
        actionsTd.className = "admin-actions-cell";

        if (!user.isAdmin) {
            const resetBtn = document.createElement("button");
            resetBtn.type = "button";
            resetBtn.className = "btn-secondary btn-xs";
            resetBtn.textContent = "Byt lösen";
            resetBtn.addEventListener("click", () => adminResetUserPassword(user));

            const delBtn = document.createElement("button");
            delBtn.type = "button";
            delBtn.className = "btn-danger btn-xs";
            delBtn.textContent = "Radera";
            delBtn.addEventListener("click", () => deleteUser(user));

            actionsTd.appendChild(resetBtn);
            actionsTd.appendChild(delBtn);
        }

        tr.appendChild(nameTd);
        tr.appendChild(roleTd);
        tr.appendChild(actionsTd);
        fragment.appendChild(tr);
    });

    board.replaceChildren(fragment);
}

function renderAdminChallenges() {
    const container = document.getElementById("admin-challenges-list");
    if (!container) return;

    const sorted = sortChallenges(db_challenges);
    const fragment = document.createDocumentFragment();

    sorted.forEach(ch => {
        const row = document.createElement("div");
        row.className = "admin-challenge-row";

        const info = document.createElement("span");
        info.className = "admin-challenge-text";

        const pts = document.createElement("strong");
        pts.className = ch.points < 0 ? "search-badge-minus" : "search-badge-plus";
        pts.textContent = ch.isFirst ? `[FTK ${ch.points}p] ` : `[${ch.points}p] `;

        info.appendChild(pts);
        info.appendChild(document.createTextNode(ch.text));

        const actions = document.createElement("div");
        actions.className = "admin-challenge-actions";

        const editBtn = document.createElement("button");
        editBtn.type = "button";
        editBtn.className = "btn-secondary btn-xs";
        editBtn.textContent = "Ändra";
        editBtn.addEventListener("click", () => editChallenge(ch));

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn-danger btn-xs";
        delBtn.textContent = "Ta bort";
        delBtn.addEventListener("click", () => deleteChallenge(ch));

        actions.appendChild(editBtn);
        actions.appendChild(delBtn);

        row.appendChild(info);
        row.appendChild(actions);
        fragment.appendChild(row);
    });

    container.replaceChildren(fragment);
}

// --- PROFIL-MODAL ---
function openUserModal(username) {
    const targetUser = db_users.find(u => u.username.toLowerCase() === username.toLowerCase());
    if (!targetUser) return;

    const score = calculateUserScore(targetUser);
    document.getElementById("modal-user-title").textContent = `${targetUser.username} (${score} p)`;

    const listContainer = document.getElementById("modal-challenges-list");
    const completedSet = new Set(targetUser.completed || []);
    const userChallenges = sortChallenges(db_challenges.filter(ch => completedSet.has(ch.id)));

    const fragment = document.createDocumentFragment();

    if (userChallenges.length === 0) {
        const emptyDiv = document.createElement("div");
        emptyDiv.className = "modal-empty";
        emptyDiv.textContent = "Inga utmaningar avklarade ännu";
        fragment.appendChild(emptyDiv);
    } else {
        userChallenges.forEach(ch => {
            const itemDiv = document.createElement("div");
            itemDiv.className = "modal-item";

            const span = document.createElement("span");
            const prefix = document.createElement("strong");
            prefix.className = ch.points < 0 ? "modal-points-minus" : "modal-points-plus";
            prefix.textContent = `${ch.points}p`;

            span.appendChild(prefix);
            span.appendChild(document.createTextNode(" " + ch.text));

            if (ch.isFirst) {
                const ftkTag = document.createElement("strong");
                ftkTag.textContent = " (FTK)";
                span.appendChild(ftkTag);
            }

            itemDiv.appendChild(span);
            fragment.appendChild(itemDiv);
        });
    }

    listContainer.replaceChildren(fragment);
    document.getElementById("user-modal").classList.add("active");
}

function closeUserModal() {
    document.getElementById("user-modal").classList.remove("active");
}

// --- QR-KOD MODAL ---
function openQrModal() {
    const modal = document.getElementById("qr-modal");
    const container = document.getElementById("qr-code-container");
    const urlText = document.getElementById("qr-url-text");
    if (!modal || !container || !urlText) return;

    const url = getShareUrl();
    urlText.textContent = url;

    if (window.PoangjaktQR && typeof window.PoangjaktQR.createQrSvgElement === "function") {
        const svg = window.PoangjaktQR.createQrSvgElement(url, { fg: "#111827", bg: "#ffffff" });
        container.replaceChildren(svg);
    }

    modal.classList.add("active");
}

function closeQrModal() {
    const modal = document.getElementById("qr-modal");
    if (modal) modal.classList.remove("active");
}

async function copyTextToClipboard(text, successMsg) {
    try {
        if (navigator.clipboard && navigator.clipboard.writeText) {
            await navigator.clipboard.writeText(text);
            showToast(successMsg);
            return;
        }
    } catch (e) {
        // Fall tillbaka på temporärt textfält
    }

    const temp = document.createElement("textarea");
    temp.value = text;
    temp.setAttribute("readonly", "");
    temp.style.position = "fixed";
    temp.style.opacity = "0";
    document.body.appendChild(temp);
    temp.select();
    try {
        document.execCommand("copy");
        showToast(successMsg);
    } catch (e) {
        showToast("Kunde inte kopiera automatiskt.", true);
    }
    document.body.removeChild(temp);
}

async function copyShareUrl() {
    await copyTextToClipboard(getShareUrl(), "Länk kopierad!");
}

// --- HÄNDELSELYSSNARE VID START ---
document.addEventListener("DOMContentLoaded", () => {
    initInstallBanner();
    initConnectionMonitor();
    setAuthMode("login");

    // Läs sparad inställning för "Dölj avklarade"
    hideCompleted = localStorage.getItem(HIDE_COMPLETED_KEY) === "1";
    const hideCompletedToggle = document.getElementById("hide-completed-toggle");
    if (hideCompletedToggle) {
        hideCompletedToggle.checked = hideCompleted;
        hideCompletedToggle.addEventListener("change", () => {
            hideCompleted = hideCompletedToggle.checked;
            localStorage.setItem(HIDE_COMPLETED_KEY, hideCompleted ? "1" : "0");
            renderAllAccordions(true);
        });
    }

    if (currentUser) {
        showGameView();
    } else {
        switchView("login-view");
    }

    // Flikar för Logga in / Skapa nytt konto
    const tabLogin = document.getElementById("tab-login");
    const tabRegister = document.getElementById("tab-register");
    if (tabLogin) tabLogin.addEventListener("click", () => setAuthMode("login"));
    if (tabRegister) tabRegister.addEventListener("click", () => setAuthMode("register"));

    const loginForm = document.getElementById("login-form");
    if (loginForm) {
        loginForm.addEventListener("submit", (e) => {
            e.preventDefault();
            handleAuth(authMode);
        });
    }

    const quickRegBtn = document.getElementById("quick-register-btn");
    if (quickRegBtn) {
        quickRegBtn.addEventListener("click", () => {
            const passInput = document.getElementById("password-input");
            setAuthMode("register");
            if (passInput && passInput.value.trim().length >= 4) {
                handleAuth("register");
            } else if (passInput) {
                passInput.focus();
            }
        });
    }

    // Visa/dölj lösenord på alla lösenordsfält
    document.querySelectorAll(".toggle-password-btn").forEach(btn => {
        btn.addEventListener("click", () => {
            const targetId = btn.getAttribute("data-target");
            const input = targetId ? document.getElementById(targetId) : null;
            if (!input) return;
            const isHidden = input.type === "password";
            input.type = isHidden ? "text" : "password";
            btn.textContent = isHidden ? "Dölj" : "Visa";
            btn.setAttribute("aria-pressed", String(isHidden));
        });
    });

    const goResetBtn = document.getElementById("go-reset-btn");
    if (goResetBtn) {
        goResetBtn.addEventListener("click", () => switchView("reset-view"));
    }

    // Lösenordsbytesformulär
    const resetForm = document.getElementById("reset-form");
    if (resetForm) {
        resetForm.addEventListener("submit", (e) => {
            e.preventDefault();
            handleChangePassword();
        });
    }

    const backLoginBtn = document.getElementById("back-login-btn");
    if (backLoginBtn) {
        backLoginBtn.addEventListener("click", () => switchView("login-view"));
    }

    // Navigation & utloggning
    const logoutBtn = document.getElementById("logout-btn");
    if (logoutBtn) logoutBtn.addEventListener("click", logout);

    const adminNavBtn = document.getElementById("admin-nav-btn");
    if (adminNavBtn) adminNavBtn.addEventListener("click", () => switchView("admin-view"));

    const backGameBtn = document.getElementById("back-game-btn");
    if (backGameBtn) backGameBtn.addEventListener("click", () => switchView("game-view"));

    // QR-kod modal
    const loginQrBtn = document.getElementById("login-qr-btn");
    const gameQrBtn = document.getElementById("game-qr-btn");
    const qrCloseBtn = document.getElementById("qr-close-btn");
    const copyUrlBtn = document.getElementById("copy-url-btn");
    const qrModal = document.getElementById("qr-modal");

    if (loginQrBtn) loginQrBtn.addEventListener("click", openQrModal);
    if (gameQrBtn) gameQrBtn.addEventListener("click", openQrModal);
    if (qrCloseBtn) qrCloseBtn.addEventListener("click", closeQrModal);
    if (copyUrlBtn) copyUrlBtn.addEventListener("click", copyShareUrl);
    if (qrModal) {
        qrModal.addEventListener("click", (e) => {
            if (e.target === qrModal) closeQrModal();
        });
    }

    // Admin: lägg till utmaning & rensa feed
    const addChallengeForm = document.getElementById("add-challenge-form");
    if (addChallengeForm) {
        addChallengeForm.addEventListener("submit", (e) => {
            e.preventDefault();
            addChallengeFromAdmin();
        });
    }

    const copyResultsBtn = document.getElementById("copy-results-btn");
    if (copyResultsBtn) copyResultsBtn.addEventListener("click", copyFinalResults);

    const clearFeedBtn = document.getElementById("clear-feed-btn");
    if (clearFeedBtn) clearFeedBtn.addEventListener("click", clearActivityFeed);

    // Sökfält
    const searchInput = document.getElementById("search-input");
    const searchDropdown = document.getElementById("search-results");
    if (searchInput && searchDropdown) {
        searchInput.addEventListener("focus", () => renderSearch(searchInput.value));
        searchInput.addEventListener("input", () => renderSearch(searchInput.value));
        document.addEventListener("click", (e) => {
            if (!e.target.closest(".search-container")) {
                searchDropdown.classList.remove("active");
            }
        });
    }

    // Profil-modal stängning
    const userModal = document.getElementById("user-modal");
    const modalCloseBtn = document.getElementById("modal-close-btn");
    if (modalCloseBtn) modalCloseBtn.addEventListener("click", closeUserModal);
    if (userModal) {
        userModal.addEventListener("click", (e) => {
            if (e.target === userModal) closeUserModal();
        });
    }

    // Escape stänger öppna modaler
    document.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        if (userModal && userModal.classList.contains("active")) closeUserModal();
        if (qrModal && qrModal.classList.contains("active")) closeQrModal();
    });

    // Uppdatera relativa tidsstämplar i händelselistan var 30:e sekund
    setInterval(() => {
        const gameView = document.getElementById("game-view");
        if (gameView && !gameView.classList.contains("hidden") && db_feed.length > 0) {
            renderActivityFeed();
        }
    }, 30000);
});
