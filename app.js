// --- GLOBALA VARIABLER (Anpassade för Firebase) ---
let db_users = [];
let db_challenges = defaultChallenges.map(ch => ({
    ...ch,
    isFirst: Boolean(ch.isFirst),
    _key: ch.id
}));
let db_challengesInFirebase = false;
let db_firstClaims = {};
let currentUser = null;
let initialLoadDone = false;
let toastTimer = null;

const positiveTiers = [1, 2, 3, 5, 10];
const SESSION_KEY = "current_session";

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

function getFirstClaimOwner(challengeId) {
    const claim = db_firstClaims[challengeId];
    if (claim && typeof claim.username === "string") {
        // Säkerställ att kontot fortfarande finns
        const stillExists = db_users.find(u => u._key === claim.userKey || u.username === claim.username);
        if (stillExists) {
            return { userKey: stillExists._key, username: stillExists.username };
        }
    }
    // Bakåtkompatibilitet för äldre data där firstClaims inte fanns ännu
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
    // Bakåtkompatibilitet för äldre konton med klartextlösenord (uppgraderas vid inloggning)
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
                // Kontot raderades av admin under pågående session
                logout();
                showToast("Ditt konto har tagits bort av admin.", true);
                return;
            }
        }

        renderLeaderboard();

        if (currentUser) {
            renderAllAccordions(true);

            // Uppdatera sökresultaten i realtid om sökrutan är öppen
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
    // Spara enbart användarnamnet lokalt — aldrig lösenord eller hash
    localStorage.setItem(SESSION_KEY, JSON.stringify({ username: currentUser.username }));
    updateWelcomeText();

    const adminNavBtn = document.getElementById("admin-nav-btn");
    if (adminNavBtn) {
        adminNavBtn.classList.toggle("hidden", !currentUser.isAdmin);
    }

    document.getElementById("username-input").value = "";
    document.getElementById("password-input").value = "";
    document.getElementById("login-error").textContent = "";
    switchView("game-view");
}

function logout() {
    localStorage.removeItem(SESSION_KEY);
    currentUser = null;
    switchView("login-view");
}

// --- INLOGGNING, REGISTRERING & LÖSENORDSBYTE ---
async function handleAuth(type) {
    const userIn = document.getElementById("username-input").value.trim();
    const passIn = document.getElementById("password-input").value.trim();
    const errorText = document.getElementById("login-error");

    errorText.textContent = "";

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
            errorText.textContent = "Namnet är redan taget!";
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
                if (current) return; // Namnet hanns tas av någon annan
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
            errorText.textContent = "Fel användarnamn eller lösenord!";
            return;
        }

        const valid = await verifyPassword(passIn, existingUser);
        if (!valid) {
            errorText.textContent = "Fel användarnamn eller lösenord!";
            return;
        }

        // Uppgradera äldre klartextlösenord automatiskt till hash vid inloggning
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
                // Kontrollera även äldre claims från användarlistan
                const existingOwner = getFirstClaimOwner(id);
                if (existingOwner && existingOwner.userKey !== user._key) {
                    showToast(`För sent! Utmaningen är redan tagen av ${existingOwner.username}.`, true);
                    renderAllAccordions(true);
                    return;
                }

                const result = await claimRef.transaction((current) => {
                    if (current && current.userKey !== user._key) {
                        return; // Avbryt — någon annan hann före!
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
            } else {
                await claimRef.transaction((current) => {
                    if (current && current.userKey === user._key) {
                        return null;
                    }
                    return current;
                });
                await setUserChallengeCompleted(user, id, false);
            }
            return;
        }

        await setUserChallengeCompleted(user, id, !isAlreadyDone);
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

        tierChallenges.forEach(ch => {
            listDiv.appendChild(createChallengeItem(ch, {
                isChecked: myCompleted.has(ch.id)
            }));
        });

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

        firstChallenges.forEach(ch => {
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

        minusChallenges.forEach(ch => {
            listDiv.appendChild(createChallengeItem(ch, {
                isChecked: myCompleted.has(ch.id),
                prefixText: `[${ch.points}p]`,
                prefixClass: "minus-badge"
            }));
        });

        details.appendChild(listDiv);
        fragment.appendChild(details);
    }

    container.replaceChildren(fragment);
}

function renderLeaderboard() {
    const board = document.getElementById("leaderboard-body");
    if (!board) return;

    const scoreboard = db_users
        .filter(user => !user.isAdmin)
        .map(user => ({
            name: user.username,
            points: calculateUserScore(user)
        }))
        .sort((a, b) => (b.points !== a.points ? b.points - a.points : a.name.localeCompare(b.name, "sv")));

    const fragment = document.createDocumentFragment();
    let currentPosition = 1;
    let previousPoints = null;

    scoreboard.forEach((player, index) => {
        if (player.points !== previousPoints) {
            currentPosition = index + 1;
        }
        previousPoints = player.points;

        const tr = document.createElement("tr");

        const posTd = document.createElement("td");
        posTd.className = "rank-cell";
        if (currentPosition <= 3) {
            const badge = document.createElement("span");
            const medalClass = currentPosition === 1 ? "gold-medal" : currentPosition === 2 ? "silver-medal" : "bronze-medal";
            badge.className = `rank-badge ${medalClass}`;
            badge.textContent = String(currentPosition);
            posTd.appendChild(badge);
        } else {
            posTd.textContent = String(currentPosition);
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

        // Frigör eventuella "Först till kvarn"-utmaningar som löparen höll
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

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "btn-danger btn-xs";
        delBtn.textContent = "Ta bort";
        delBtn.addEventListener("click", () => deleteChallenge(ch));

        row.appendChild(info);
        row.appendChild(delBtn);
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

// --- HÄNDELSELYSSNARE VID START ---
document.addEventListener("DOMContentLoaded", () => {
    if (currentUser) {
        showGameView();
    } else {
        switchView("login-view");
    }

    // Inloggningsformulär (stöder Enter för inloggning)
    const loginForm = document.getElementById("login-form");
    if (loginForm) {
        loginForm.addEventListener("submit", (e) => {
            e.preventDefault();
            handleAuth("login");
        });
    }

    const registerBtn = document.getElementById("register-btn");
    if (registerBtn) {
        registerBtn.addEventListener("click", () => handleAuth("register"));
    }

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

    // Admin: lägg till utmaning
    const addChallengeForm = document.getElementById("add-challenge-form");
    if (addChallengeForm) {
        addChallengeForm.addEventListener("submit", (e) => {
            e.preventDefault();
            addChallengeFromAdmin();
        });
    }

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

    // Modal-stängning (X, bakgrund och Escape)
    const modal = document.getElementById("user-modal");
    const modalCloseBtn = document.getElementById("modal-close-btn");
    if (modalCloseBtn) modalCloseBtn.addEventListener("click", closeUserModal);
    if (modal) {
        modal.addEventListener("click", (e) => {
            if (e.target === modal) closeUserModal();
        });
    }
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && modal && modal.classList.contains("active")) {
            closeUserModal();
        }
    });
});
