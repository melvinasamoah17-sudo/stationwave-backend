/* =============================================
   STATIONWAVE — auth.js
   
   Handles all Firebase Authentication:
   - Google Sign-In
   - Email / Password Sign-Up & Login
   - Persistent sessions (Firebase handles this)
   - User profile stored in Firestore
   - Auth state drives the entire UI gate

   SETUP:
   1. Go to https://console.firebase.google.com
   2. Create a project → add a Web app
   3. Copy your firebaseConfig below
   4. Enable Authentication → Google + Email/Password
   5. Enable Firestore Database
   ============================================= */

'use strict';

/* ─────────────────────────────────────────────
   🔧 PASTE YOUR FIREBASE CONFIG HERE
   (From Firebase Console → Project Settings → Your apps)
───────────────────────────────────────────── */
// Import the functions you need from the SDKs you need
import { initializeApp } from "firebase/app";
import { getAnalytics } from "firebase/analytics";
// TODO: Add SDKs for Firebase products that you want to use
// https://firebase.google.com/docs/web/setup#available-libraries


const firebaseConfig = {
  apiKey: "AIzaSyDSxIdMPYx62Z3jPYBvb9SBQEGACIwQzZk",
  authDomain: "stationwave-be66f.firebaseapp.com",
  projectId: "stationwave-be66f",
  storageBucket: "stationwave-be66f.firebasestorage.app",
  messagingSenderId: "462554381427",
  appId: "1:462554381427:web:0ebcf1fc70515f6a6b3e06",
  measurementId: "G-H9JWVBTTX5"
};

// Initialize Firebase
const app = initializeApp(firebaseConfig);
const analytics = getAnalytics(app);

/* ─────────────────────────────────────────────
   Firebase SDK imports (loaded via CDN in index.html)
   We reference them from the global window.firebase object
───────────────────────────────────────────── */
let fbApp, fbAuth, fbDb;

/* Current signed-in user — exposed globally so app.js can read it */
window.currentUser = null;

/* ─────────────────────────────────────────────
   INIT
───────────────────────────────────────────── */
function initFirebase() {
  fbApp  = firebase.initializeApp(FIREBASE_CONFIG);
  fbAuth = firebase.auth();
  fbDb   = firebase.firestore();

  /* Listen for auth state changes */
  fbAuth.onAuthStateChanged(async user => {
    if (user) {
      /* Signed in */
      window.currentUser = user;
      const profile = await loadOrCreateProfile(user);
      onSignedIn(user, profile);
    } else {
      /* Signed out */
      window.currentUser = null;
      onSignedOut();
    }
  });
}

/* ─────────────────────────────────────────────
   AUTH STATE CALLBACKS
───────────────────────────────────────────── */
function onSignedIn(user, profile) {
  /* Hide auth screen, show main app */
  document.getElementById('auth-screen').style.display  = 'none';
  document.getElementById('home').classList.add('active');

  /* Populate nav user chip */
  renderUserChip(user, profile);

  /* Pre-fill display name in create/join modals */
  const displayName = profile.displayName || user.displayName || '';
  const nameInputs  = ['create-name', 'join-name', 'prompt-name'];
  nameInputs.forEach(id => {
    const el = document.getElementById(id);
    if (el && !el.value) el.value = displayName;
  });

  /* Let app.js know auth is ready */
  if (typeof onAuthReady === 'function') onAuthReady(user, profile);
}

function onSignedOut() {
  /* Show auth screen, hide app screens */
  document.getElementById('auth-screen').style.display = 'flex';
  document.querySelectorAll('.screen').forEach(s => s.classList.remove('active'));

  clearAuthForms();
  renderUserChip(null, null);
}

/* ─────────────────────────────────────────────
   FIRESTORE PROFILE
───────────────────────────────────────────── */
async function loadOrCreateProfile(user) {
  const ref = fbDb.collection('users').doc(user.uid);
  const doc = await ref.get();

  if (doc.exists) {
    /* Update last seen */
    await ref.update({ lastSeen: firebase.firestore.FieldValue.serverTimestamp() });
    return doc.data();
  } else {
    /* First time — create profile */
    const profile = {
      uid:         user.uid,
      displayName: user.displayName || generateUsername(),
      email:       user.email || '',
      photoURL:    user.photoURL || null,
      bio:         '',
      roomsHosted: 0,
      joinedAt:    firebase.firestore.FieldValue.serverTimestamp(),
      lastSeen:    firebase.firestore.FieldValue.serverTimestamp(),
    };
    await ref.set(profile);
    return profile;
  }
}

async function updateProfile(updates) {
  if (!window.currentUser) return;
  const ref = fbDb.collection('users').doc(window.currentUser.uid);
  await ref.update({ ...updates, lastSeen: firebase.firestore.FieldValue.serverTimestamp() });

  /* Update display name in Firebase Auth too */
  if (updates.displayName) {
    await window.currentUser.updateProfile({ displayName: updates.displayName });
  }
}

async function getProfile(uid) {
  const doc = await fbDb.collection('users').doc(uid).get();
  return doc.exists ? doc.data() : null;
}

/* Increment rooms hosted counter */
async function incrementRoomsHosted() {
  if (!window.currentUser) return;
  const ref = fbDb.collection('users').doc(window.currentUser.uid);
  await ref.update({ roomsHosted: firebase.firestore.FieldValue.increment(1) });
}

/* ─────────────────────────────────────────────
   SIGN IN METHODS
───────────────────────────────────────────── */

/* Google */
async function signInWithGoogle() {
  setAuthLoading(true, 'google');
  try {
    const provider = new firebase.auth.GoogleAuthProvider();
    provider.addScope('profile');
    provider.addScope('email');
    await fbAuth.signInWithPopup(provider);
    /* onAuthStateChanged handles the rest */
  } catch (err) {
    showAuthError(getAuthErrorMessage(err));
  } finally {
    setAuthLoading(false, 'google');
  }
}

/* Email sign-up */
async function signUpWithEmail() {
  const email    = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;
  const name     = document.getElementById('auth-displayname').value.trim();

  if (!email || !password || !name) {
    showAuthError('Please fill in all fields');
    return;
  }
  if (password.length < 6) {
    showAuthError('Password must be at least 6 characters');
    return;
  }

  setAuthLoading(true, 'email');
  try {
    const cred = await fbAuth.createUserWithEmailAndPassword(email, password);
    /* Set display name immediately */
    await cred.user.updateProfile({ displayName: name });
    /* Force a refresh so onAuthStateChanged picks up the name */
    await cred.user.reload();
  } catch (err) {
    showAuthError(getAuthErrorMessage(err));
  } finally {
    setAuthLoading(false, 'email');
  }
}

/* Email sign-in */
async function signInWithEmail() {
  const email    = document.getElementById('auth-email').value.trim();
  const password = document.getElementById('auth-password').value;

  if (!email || !password) {
    showAuthError('Please enter your email and password');
    return;
  }

  setAuthLoading(true, 'email');
  try {
    await fbAuth.signInWithEmailAndPassword(email, password);
  } catch (err) {
    showAuthError(getAuthErrorMessage(err));
  } finally {
    setAuthLoading(false, 'email');
  }
}

/* Password reset */
async function sendPasswordReset() {
  const email = document.getElementById('auth-email').value.trim();
  if (!email) { showAuthError('Enter your email address first'); return; }
  try {
    await fbAuth.sendPasswordResetEmail(email);
    showAuthSuccess('Reset email sent — check your inbox');
  } catch (err) {
    showAuthError(getAuthErrorMessage(err));
  }
}

/* Sign out */
async function signOut() {
  if (typeof leaveRoom === 'function') leaveRoom(true);
  await fbAuth.signOut();
  showToast('👋 Signed out');
}

/* ─────────────────────────────────────────────
   GET ID TOKEN (for backend verification)
───────────────────────────────────────────── */
async function getIdToken() {
  if (!window.currentUser) return null;
  return window.currentUser.getIdToken(/* forceRefresh */ false);
}

/* Expose globally so app.js can attach it to API calls */
window.getIdToken = getIdToken;

/* ─────────────────────────────────────────────
   PROFILE MODAL
───────────────────────────────────────────── */
async function openProfileModal() {
  if (!window.currentUser) return;

  const profile = await getProfile(window.currentUser.uid);
  if (!profile) return;

  document.getElementById('profile-displayname').value = profile.displayName || '';
  document.getElementById('profile-bio').value         = profile.bio          || '';
  document.getElementById('profile-email').textContent = window.currentUser.email || '—';
  document.getElementById('profile-rooms').textContent = profile.roomsHosted || 0;
  document.getElementById('profile-photo').src         =
    profile.photoURL || `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(profile.displayName || 'SW')}`;

  document.getElementById('profile-modal').classList.add('open');
}

async function saveProfile() {
  const displayName = document.getElementById('profile-displayname').value.trim();
  const bio         = document.getElementById('profile-bio').value.trim();

  if (!displayName) { showToast('Display name cannot be empty'); return; }

  try {
    await updateProfile({ displayName, bio });

    /* Refresh the nav chip */
    const profile = await getProfile(window.currentUser.uid);
    renderUserChip(window.currentUser, profile);

    /* Update name fields in modals */
    ['create-name','join-name','prompt-name'].forEach(id => {
      const el = document.getElementById(id);
      if (el) el.value = displayName;
    });

    document.getElementById('profile-modal').classList.remove('open');
    showToast('✅ Profile saved');
  } catch (err) {
    showToast('❌ Could not save: ' + err.message);
  }
}

/* ─────────────────────────────────────────────
   UI HELPERS
───────────────────────────────────────────── */
function renderUserChip(user, profile) {
  const chip = document.getElementById('user-chip');
  if (!chip) return;

  if (!user) {
    chip.innerHTML = '';
    chip.style.display = 'none';
    return;
  }

  const name    = profile?.displayName || user.displayName || user.email?.split('@')[0] || 'User';
  const photoURL = profile?.photoURL || user.photoURL ||
    `https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}`;

  chip.style.display = 'flex';
  chip.innerHTML = `
    <img src="${photoURL}" alt="${name}" class="user-avatar-img"
         onerror="this.src='https://api.dicebear.com/7.x/initials/svg?seed=${encodeURIComponent(name)}'">
    <span class="user-chip-name">${escapeHtml(name)}</span>
    <div class="user-chip-menu">
      <button onclick="openProfileModal()">✏️ Edit Profile</button>
      <button onclick="signOut()">👋 Sign Out</button>
    </div>
  `;

  chip.onclick = (e) => {
    e.stopPropagation();
    chip.classList.toggle('open');
  };
  document.addEventListener('click', () => chip.classList.remove('open'), { once: false });
}

/* Switch between Login / Sign-up tabs */
function showAuthTab(tab) {
  document.querySelectorAll('.auth-tab').forEach(t => t.classList.remove('active'));
  document.querySelectorAll('.auth-tab-content').forEach(t => t.classList.remove('active'));
  document.querySelector(`.auth-tab[data-tab="${tab}"]`).classList.add('active');
  document.getElementById(`auth-${tab}`).classList.add('active');
  clearAuthForms();
}

function clearAuthForms() {
  ['auth-email','auth-password','auth-displayname'].forEach(id => {
    const el = document.getElementById(id);
    if (el) el.value = '';
  });
  showAuthError('');
}

function showAuthError(msg) {
  const el = document.getElementById('auth-error');
  if (!el) return;
  el.textContent = msg;
  el.style.display = msg ? 'block' : 'none';
}

function showAuthSuccess(msg) {
  const el = document.getElementById('auth-success');
  if (!el) return;
  el.textContent = msg;
  el.style.display = msg ? 'block' : 'none';
  setTimeout(() => { el.style.display = 'none'; }, 4000);
}

function setAuthLoading(loading, type) {
  const btn = document.getElementById(type === 'google' ? 'google-btn' : 'email-submit-btn');
  if (!btn) return;
  btn.disabled    = loading;
  btn.textContent = loading
    ? 'Please wait…'
    : (type === 'google' ? '🔵 Continue with Google' : (isSignUpMode() ? 'CREATE ACCOUNT' : 'SIGN IN'));
}

function isSignUpMode() {
  return document.getElementById('auth-signup')?.classList.contains('active');
}

/* ─────────────────────────────────────────────
   ERROR MESSAGES
───────────────────────────────────────────── */
function getAuthErrorMessage(err) {
  const map = {
    'auth/user-not-found':       'No account found with this email',
    'auth/wrong-password':       'Incorrect password',
    'auth/email-already-in-use': 'An account already exists with this email',
    'auth/weak-password':        'Password must be at least 6 characters',
    'auth/invalid-email':        'Please enter a valid email address',
    'auth/too-many-requests':    'Too many attempts — try again later',
    'auth/network-request-failed': 'Network error — check your connection',
    'auth/popup-closed-by-user': 'Sign-in cancelled',
    'auth/cancelled-popup-request': '',
  };
  return map[err.code] || err.message || 'Authentication error';
}

/* ─────────────────────────────────────────────
   UTILS
───────────────────────────────────────────── */
function generateUsername() {
  const adj  = ['Cool','Neon','Smooth','Vibing','Fresh','Deep','Wave','Hazy','Loud','Electric'];
  const noun = ['DJ','Listener','Host','Wave','Beat','Rider','Tune','Station','Voice','Sound'];
  return adj[Math.floor(Math.random()*adj.length)] + noun[Math.floor(Math.random()*noun.length)] + Math.floor(Math.random()*99);
}

function escapeHtml(s = '') {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;');
}

/* ─────────────────────────────────────────────
   BOOT
───────────────────────────────────────────── */
document.addEventListener('DOMContentLoaded', initFirebase);