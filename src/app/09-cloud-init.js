        // --- CLOUD INIT ---
        let app, auth, db;
        let isCloudActive = false;
        let appId = 'default-app-id';
        let firestoreOps = null;

        async function initializeCloudServices() {
            try {
                const configSealed = typeof __firebase_config_sealed !== 'undefined' && __firebase_config_sealed === true;
                const configStr = configSealed && typeof __firebase_config !== 'undefined' ? __firebase_config : null;
                if (configStr) {
                    const firebaseConfig = JSON.parse(configStr);
                    const { initializeApp } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-app.js");
                    const { getAuth, signInAnonymously, onAuthStateChanged } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-auth.js");
                    const { getFirestore, doc, setDoc, getDoc } = await import("https://www.gstatic.com/firebasejs/11.6.1/firebase-firestore.js");
                    app = initializeApp(firebaseConfig);
                    auth = getAuth(app);
                    db = getFirestore(app);
                    firestoreOps = { doc, setDoc, getDoc };
                    appId = configSealed && typeof __app_id !== 'undefined' ? __app_id : 'default-app-id';
                    // Register the auth-state subscriber BEFORE attempting
                    // sign-in so we don't miss the first auth event. We DO NOT
                    // set isCloudActive=true eagerly here — signInAnonymously
                    // can reject (network/CORS/etc) and `await` resolves even
                    // after a rejections-only `.catch`, leaving
                    // auth.currentUser momentarily null mid-failure. Setting
                    // isCloudActive prematurely would let the firestore write
                    // paths fire before onAuthStateChanged corrects the state.
                    onAuthStateChanged(auth, (user) => {
                        state.userAuth = user;
                        isCloudActive = !!user;
                    });
                    // Kick off the anonymous sign-in. The auth-state subscriber
                    // above will flip isCloudActive=true when the user lands.
                    await signInAnonymously(auth).catch((e) => console.error('Anonymous sign-in failed:', e));
                    // Head-start userAuth so the *first* render sees a user
                    // without waiting for the microtask-delayed auth-callback
                    // tick. After await signInAnonymously, currentUser is
                    // synchronously populated on success and null on failure.
                    state.userAuth = auth.currentUser;
                }
            } catch (e) { console.warn("MeteoNexus: Cloud Connection Blocked or Failed.", e); }
        }

