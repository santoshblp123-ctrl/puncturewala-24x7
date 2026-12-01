/**
 * PunctureWala 24x7 — Real-Time Relay Server
 * Connects Customer App (port 3000) ↔ Admin Dashboard (port 3001)
 * Server runs on port 3002
 *
 * Features:
 *  - POST /api/book       → Customer submits booking + GPS location
 *  - GET  /api/orders     → Admin fetches all orders
 *  - GET  /api/events     → SSE stream → Admin gets live push notifications
 *  - POST /api/van-status → Admin toggles van free/busy → Customer sees update
 *  - GET  /api/van-status → Customer polls van availability
 */

const http = require('http');
const url  = require('url');
const fs   = require('fs');
const nodePath = require('path');
const crypto = require('crypto');

const CUSTOMER_PORT = 3000;
const ADMIN_PORT = 3001;
const RELAY_PORT = 3002;

// Persistent disk storage
const DATA_DIR = nodePath.join(__dirname, 'data');
const ORDERS_FILE = nodePath.join(DATA_DIR, 'orders.json');
const USERS_FILE = nodePath.join(DATA_DIR, 'users.json');
const MECHANICS_FILE = nodePath.join(DATA_DIR, 'mechanics.json');

function saveOrdersToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(ORDERS_FILE, JSON.stringify(orders, null, 2), 'utf8');
  } catch(e) {}
}

// In-memory store (starts completely clean, loads from disk if present)
let orders = [];
let users = [];

let defaultMechanics = [
  { id: 'M-1', name: 'संतोष मिस्त्री', role: 'वरिष्ठ टेक्नीशियन', phone: '9876543210', vehicle: 'HP64-BT-9821', ordersToday: 12, rating: '4.9', status: 'free' },
  { id: 'M-2', name: 'सुरेश कुमार', role: 'टेक्नीशियन', phone: '9876543211', vehicle: 'DL3C-AE-7740', ordersToday: 9, rating: '4.7', status: 'busy' }
];
let mechanicsList = [...defaultMechanics];

function saveMechanicsToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(MECHANICS_FILE, JSON.stringify(mechanicsList, null, 2), 'utf8');
  } catch(e) {}
}

function loadMechanicsFromDisk() {
  try {
    if (fs.existsSync(MECHANICS_FILE)) {
      const raw = fs.readFileSync(MECHANICS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed) && parsed.length > 0) {
        mechanicsList = parsed;
      }
    }
  } catch(e) {}
}
loadMechanicsFromDisk();

function normalizeUserEmail(email) {
  return String(email || '').trim().toLowerCase();
}

function normalizeUserPhoneKey(phone) {
  const digits = String(phone || '').replace(/\D/g, '');
  if (digits.length >= 10) return digits.slice(-10);
  return '';
}

function formatCanonicalUserPhone(phone) {
  const key = normalizeUserPhoneKey(phone);
  return key ? `+91 ${key}` : String(phone || '').trim();
}

function getNextUserId(list) {
  let maxNum = 1000;
  for (const u of (list || [])) {
    const m = /^USR-(\d+)$/i.exec(String(u && u.id || '').trim());
    if (m) {
      const n = parseInt(m[1], 10);
      if (Number.isFinite(n) && n > maxNum) maxNum = n;
    }
  }
  return 'USR-' + (maxNum + 1);
}

function findUserByIdentity(list, { email = '', phoneKey = '', uid = '', id = '', excludeId = '' } = {}) {
  const arr = list || [];
  if (email) {
    const byEmail = arr.find(u => (!excludeId || u.id !== excludeId) && normalizeUserEmail(u.email) === email);
    if (byEmail) return byEmail;
  }
  if (phoneKey) {
    const byPhone = arr.find(u => (!excludeId || u.id !== excludeId) && normalizeUserPhoneKey(u.phone) === phoneKey);
    if (byPhone) return byPhone;
  }
  if (uid) {
    const byUid = arr.find(u => (!excludeId || u.id !== excludeId) && String(u.uid || '').trim() === uid);
    if (byUid) return byUid;
  }
  if (id) {
    const byId = arr.find(u => (!excludeId || u.id !== excludeId) && String(u.id || '').trim() === id);
    if (byId) return byId;
  }
  return null;
}

function deduplicateUsersList(rawList) {
  const list = Array.isArray(rawList) ? rawList : [];
  let changed = false;
  const merged = [];
  // Iterate oldest-first so earliest created account retains canonical ID & UID
  for (let i = list.length - 1; i >= 0; i--) {
    const item = list[i];
    if (!item || typeof item !== 'object') {
      changed = true;
      continue;
    }
    const email = normalizeUserEmail(item.email);
    const phoneKey = normalizeUserPhoneKey(item.phone);
    const uid = String(item.uid || '').trim();
    const canonPhone = phoneKey ? `+91 ${phoneKey}` : String(item.phone || '').trim();
    const existing = findUserByIdentity(merged, { email, phoneKey, uid });
    if (existing) {
      const aFirst = Number(existing.firstLogin) || 0;
      const bFirst = Number(item.firstLogin) || 0;
      if (bFirst > 0 && (aFirst === 0 || bFirst < aFirst)) existing.firstLogin = bFirst;
      existing.lastLogin = Math.max(Number(existing.lastLogin) || 0, Number(item.lastLogin) || 0) || existing.lastLogin;
      existing.loginCount = (Number(existing.loginCount) || 1) + (Number(item.loginCount) || 1);
      existing.totalOrders = (Number(existing.totalOrders) || 0) + (Number(item.totalOrders) || 0);
      const itemName = String(item.name || '').trim();
      if ((!existing.name || existing.name === 'ग्राहक') && itemName && itemName !== 'ग्राहक') {
        existing.name = itemName;
      }
      if (!existing.email && email) existing.email = email;
      if (!existing.phone && canonPhone) existing.phone = canonPhone;
      if (!existing.photoURL && item.photoURL) existing.photoURL = String(item.photoURL).trim();
      if (!existing.defaultVehicle && item.defaultVehicle) existing.defaultVehicle = String(item.defaultVehicle).trim();
      changed = true;
      continue;
    }
    const copy = { ...item };
    if (email && copy.email !== email) { copy.email = email; changed = true; }
    if (canonPhone && copy.phone !== canonPhone) { copy.phone = canonPhone; changed = true; }
    merged.unshift(copy);
  }
  const seenIds = new Set();
  for (let i = merged.length - 1; i >= 0; i--) {
    if (!merged[i].id || seenIds.has(merged[i].id)) {
      merged[i].id = getNextUserId(merged);
      changed = true;
    }
    seenIds.add(merged[i].id);
  }
  return { list: merged, changed };
}

function saveUsersToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(USERS_FILE, JSON.stringify(users, null, 2), 'utf8');
  } catch(e) {}
}

function loadUsersFromDisk() {
  try {
    if (fs.existsSync(USERS_FILE)) {
      const raw = fs.readFileSync(USERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        const deduped = deduplicateUsersList(parsed);
        users = deduped.list;
        if (deduped.changed) {
          saveUsersToDisk();
        }
      }
    }
  } catch(e) {}
}
loadUsersFromDisk();

let orderCounter = 1000;
let vanStatus = { free: true, busyMinutes: 0, appOnline: true, offlineReason: '' };
let apkDownloads = { count: 0, lastDownloadAt: null };
let adminClients = []; // SSE connections from Admin
let customerClients = {}; // SSE connections from Customer { orderId: [res,...] }
let mechanicLocs = {}; // Latest mechanic location per orderId
let otpStore = {}; // OTP per orderId { otp, verified }
let mechanicContact = {
  name: 'SANTOSH (ऑन-ड्यूटी)',
  phone: '9876543210',
  tagline: 'सीधे कॉल करें • 10-15 मिनट में ऑन-साइट पहुँचेगा'
};
let shopLocation = {
  name: 'संतोष टायर & पंचर वर्क्स (मेन वर्कशॉप)',
  address: 'NH-205 हाईवे, बिलासपुर (HP)',
  landmark: '31°19\'48.8"N 76°52\'23.9"E',
  phone: '9876543210',
  timings: '24×7 खुला है (Always Open)',
  lat: 31.3302174,
  lng: 76.8732986,
  distanceKm: 2.1
};
const STATE_FILE = nodePath.join(DATA_DIR, 'state.json');
const DEFAULT_RATES = {
  baseVisit: 150,
  freeKm: 2,
  perKm: 15,
  vipCharge: 150,
  nightCharge: 100,
  bikePuncture: 60,
  carPuncture: 100,
  tubePuncture: 120,
  stepneyChange: 150,
  airRefill: 50
};
let ratesConfig = { ...DEFAULT_RATES };
const INITIAL_ADMIN_SALT = 'c2032e07318cb806c74e95a2a0f063b2';
const INITIAL_ADMIN_HASH = '359fb7ea55d9e76997d1a6131d4ce8b37fcf4b04eaa89a3e58f68949e018b0f1';
let adminAuth = {
  salt: '',
  passwordHash: '',
  tokenSecret: '',
  passwordChangedAt: 0
};

function hashAdminPassword(password, salt) {
  return crypto.pbkdf2Sync(String(password || ''), String(salt || ''), 100000, 32, 'sha256').toString('hex');
}

function ensureAdminAuthInitialized() {
  let dirty = false;
  if (!adminAuth || typeof adminAuth !== 'object') {
    adminAuth = { salt: '', passwordHash: '', tokenSecret: '', passwordChangedAt: 0 };
    dirty = true;
  }
  if (!adminAuth.salt || !adminAuth.passwordHash) {
    if (process.env.ADMIN_PASSWORD) {
      adminAuth.salt = crypto.randomBytes(16).toString('hex');
      adminAuth.passwordHash = hashAdminPassword(process.env.ADMIN_PASSWORD, adminAuth.salt);
    } else {
      adminAuth.salt = INITIAL_ADMIN_SALT;
      adminAuth.passwordHash = INITIAL_ADMIN_HASH;
    }
    adminAuth.passwordChangedAt = Date.now();
    dirty = true;
  }
  if (!adminAuth.tokenSecret) {
    adminAuth.tokenSecret = crypto.randomBytes(32).toString('hex');
    dirty = true;
  }
  if (dirty) saveStateToDisk();
}

function verifyAdminPassword(password) {
  ensureAdminAuthInitialized();
  const candidateHex = hashAdminPassword(password, adminAuth.salt);
  try {
    const a = Buffer.from(candidateHex, 'hex');
    const b = Buffer.from(String(adminAuth.passwordHash || ''), 'hex');
    if (a.length === 0 || a.length !== b.length) return false;
    return crypto.timingSafeEqual(a, b);
  } catch (e) {
    return false;
  }
}

function issueAdminToken(remember = false) {
  ensureAdminAuthInitialized();
  const now = Date.now();
  const ttlMs = remember ? (30 * 24 * 60 * 60 * 1000) : (12 * 60 * 60 * 1000);
  const payload = {
    role: 'admin',
    iat: now,
    exp: now + ttlMs,
    ver: Number(adminAuth.passwordChangedAt) || 0
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', adminAuth.tokenSecret).update(payloadB64).digest('base64url');
  return { token: `${payloadB64}.${sig}`, expiresAt: payload.exp };
}

function extractAdminToken(req, parsed) {
  const xTok = req.headers['x-admin-token'];
  if (xTok && typeof xTok === 'string') return xTok.trim();
  const auth = req.headers['authorization'];
  if (auth && typeof auth === 'string' && /^Bearer\s+/i.test(auth)) {
    return auth.replace(/^Bearer\s+/i, '').trim();
  }
  if (parsed && parsed.query && parsed.query.adminToken) {
    return String(parsed.query.adminToken).trim();
  }
  return '';
}

function isValidAdminToken(token) {
  if (!token || typeof token !== 'string' || !token.includes('.')) return false;
  ensureAdminAuthInitialized();
  const parts = token.split('.');
  if (parts.length !== 2) return false;
  const [payloadB64, sig] = parts;
  if (!payloadB64 || !sig) return false;
  try {
    const expectedSig = crypto.createHmac('sha256', adminAuth.tokenSecret).update(payloadB64).digest('base64url');
    const a = Buffer.from(sig, 'utf8');
    const b = Buffer.from(expectedSig, 'utf8');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return false;
    const payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
    if (!payload || payload.role !== 'admin') return false;
    if (!payload.exp || Date.now() > Number(payload.exp)) return false;
    if (Number(payload.ver || 0) !== Number(adminAuth.passwordChangedAt || 0)) return false;
    return true;
  } catch (e) {
    return false;
  }
}

function requireAdminAuth(req, res, parsed) {
  const token = extractAdminToken(req, parsed);
  if (!isValidAdminToken(token)) {
    json(res, {
      success: false,
      authRequired: true,
      error: 'एडमिन पैनल पासवर्ड सत्यापन आवश्यक है (Unauthorized)'
    }, 401);
    return false;
  }
  return true;
}

function saveStateToDisk() {
  try {
    if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
    let stateData = {};
    if (fs.existsSync(STATE_FILE)) {
      try { stateData = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {}; } catch(e) {}
    }
    stateData.rates = ratesConfig;
    stateData.orderCounter = orderCounter;
    stateData.vanStatus = vanStatus;
    stateData.mechanicContact = mechanicContact;
    stateData.shopLocation = shopLocation;
    stateData.apkDownloads = apkDownloads;
    stateData.adminAuth = adminAuth;
    fs.writeFileSync(STATE_FILE, JSON.stringify(stateData, null, 2), 'utf8');
  } catch(e) {}
}

function saveRatesToDisk() { saveStateToDisk(); }

function loadStateFromDisk() {
  try {
    if (fs.existsSync(STATE_FILE)) {
      const stateData = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) || {};
      if (stateData.rates) ratesConfig = { ...DEFAULT_RATES, ...stateData.rates };
      if (typeof stateData.orderCounter === 'number' && stateData.orderCounter > orderCounter) {
        orderCounter = stateData.orderCounter;
      }
      if (stateData.vanStatus && typeof stateData.vanStatus === 'object') {
        vanStatus = { ...vanStatus, ...stateData.vanStatus };
        if (typeof vanStatus.appOnline !== 'boolean') vanStatus.appOnline = true;
      }
      if (stateData.mechanicContact && stateData.mechanicContact.phone) {
        mechanicContact = { ...mechanicContact, ...stateData.mechanicContact };
      }
      if (stateData.shopLocation && stateData.shopLocation.name) {
        shopLocation = { ...shopLocation, ...stateData.shopLocation };
      }
      if (stateData.apkDownloads && typeof stateData.apkDownloads.count === 'number') {
        apkDownloads = { ...apkDownloads, ...stateData.apkDownloads };
      }
      if (stateData.adminAuth && typeof stateData.adminAuth === 'object') {
        adminAuth = { ...adminAuth, ...stateData.adminAuth };
      }
    }
  } catch(e) {}
  ensureAdminAuthInitialized();
}
loadStateFromDisk();

function loadOrdersFromDisk() {
  try {
    if (fs.existsSync(ORDERS_FILE)) {
      const raw = fs.readFileSync(ORDERS_FILE, 'utf8');
      const parsed = JSON.parse(raw);
      if (Array.isArray(parsed)) {
        orders = parsed;
      }
    }
  } catch(e) {}

  // Ensure orderCounter is always strictly above any existing PW-<num> ID on disk
  orders.forEach(o => {
    const num = parseInt(String(o.id || '').replace(/\D/g, ''), 10);
    if (Number.isFinite(num) && num > orderCounter) {
      orderCounter = num;
    }
  });

  // Deduplicate any pre-existing colliding IDs (oldest retains ID, newer gets next unique ID)
  const seen = new Set();
  let fixedDuplicates = false;
  for (let i = orders.length - 1; i >= 0; i--) {
    const o = orders[i];
    if (!o.id || seen.has(o.id)) {
      let nextId;
      do { nextId = 'PW-' + (++orderCounter); } while (seen.has(nextId));
      o.id = nextId;
      fixedDuplicates = true;
    }
    seen.add(o.id);
    if (o.otp && (o.otpSent || o.status === 'arrived' || o.otpVerified)) {
      otpStore[o.id] = { otp: o.otp, verified: Boolean(o.otpVerified), createdAt: o.timestamp || Date.now() };
    }
  }
  if (fixedDuplicates) {
    saveOrdersToDisk();
    saveStateToDisk();
  }
}
loadOrdersFromDisk();

let savedVehicleModels = [
  'Maruti Swift', 'Hyundai Creta', 'Hero Splendor', 'Mahindra Thar',
  'Mahindra Scorpio', 'Honda Activa', 'Bajaj Pulsar', 'Maruti Baleno',
  'Toyota Innova', 'Tata Nexon', 'Hyundai i20', 'Royal Enfield Classic 350'
];
let feedbackList    = [];

// ── Utility ────────────────────────────────────────────────────────────────
function genOrderId() {
  let candidate;
  do {
    candidate = 'PW-' + (++orderCounter);
  } while (orders.some(o => o.id === candidate));
  saveStateToDisk();
  return candidate;
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Admin-Token, X-Requested-With');
}

function json(res, data, status = 200) {
  cors(res);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store, no-cache, must-revalidate'
  });
  res.end(JSON.stringify(data));
}

function readBody(req) {
  return new Promise(resolve => {
    let chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      try {
        const raw = Buffer.concat(chunks).toString('utf8');
        resolve(JSON.parse(raw));
      }
      catch { resolve({}); }
    });
  });
}

// ── Push event to all Admin SSE clients ────────────────────────────────────
function pushToAdmin(eventName, data) {
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(data)}\n\n`;
  adminClients = adminClients.filter(client => {
    try {
      client.write(payload);
      return true;
    } catch {
      return false;
    }
  });
  console.log(`[PUSH] '${eventName}' pushed to ${adminClients.length} client(s)`);
}

// ── HTTP Server ─────────────────────────────────────────────────────────────
const server = http.createServer(async (req, res) => {
  const parsed  = url.parse(req.url, true);
  const path    = parsed.pathname;
  const method  = req.method;

  // CORS preflight
  if (method === 'OPTIONS') { cors(res); res.writeHead(204); res.end(); return; }

  function sanitizeExtraItems(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const name = String(item.name || '').trim().slice(0, 80);
      if (!name) continue;
      const qtyRaw = parseInt(item.qty, 10);
      const qty = Number.isFinite(qtyRaw) ? Math.max(1, Math.min(99, qtyRaw)) : 1;
      const priceRaw = Number(item.price);
      const price = (Number.isFinite(priceRaw) && priceRaw >= 0) ? Math.min(100000, Math.round(priceRaw)) : 0;
      const id = String(item.id || ('item-' + (out.length + 1))).trim().slice(0, 48);
      out.push({ id, name, qty, price });
      if (out.length >= 30) break;
    }
    return out;
  }

  // ── GET /api/admin-verify (or /api/admin-auth/verify) ───────────────────
  if ((path === '/api/admin-verify' || path === '/api/admin-auth/verify') && method === 'GET') {
    ensureAdminAuthInitialized();
    const ok = isValidAdminToken(extractAdminToken(req, parsed));
    return json(res, { success: true, authenticated: ok, configured: true });
  }

  // ── POST /api/admin-login (or /api/admin-auth/login) ────────────────────
  if ((path === '/api/admin-login' || path === '/api/admin-auth/login') && method === 'POST') {
    const body = await readBody(req);
    const password = String(body.password || '');
    const remember = Boolean(body.remember);
    if (!password) {
      return json(res, { success: false, authenticated: false, error: '⚠️ कृपया एडमिन पासवर्ड दर्ज करें!' }, 400);
    }
    if (!verifyAdminPassword(password)) {
      console.log('[ADMIN AUTH] Invalid password attempt');
      return json(res, { success: false, authenticated: false, error: '⚠️ गलत पासवर्ड! कृपया सही एडमिन पासवर्ड दर्ज करें।' }, 401);
    }
    const { token, expiresAt } = issueAdminToken(remember);
    console.log('[ADMIN AUTH] Admin unlocked successfully');
    return json(res, { success: true, authenticated: true, token, expiresAt });
  }

  // ── POST /api/admin-change-password (or /api/admin-auth/change-password) ─
  if ((path === '/api/admin-change-password' || path === '/api/admin-auth/change-password') && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const currentPassword = String(body.currentPassword || '');
    const newPassword = String(body.newPassword || '').trim();
    if (!verifyAdminPassword(currentPassword)) {
      return json(res, { success: false, error: '⚠️ वर्तमान (पुराना) पासवर्ड गलत है!' }, 401);
    }
    if (newPassword.length < 4) {
      return json(res, { success: false, error: '⚠️ नया पासवर्ड कम से कम 4 अक्षर/अंक का होना चाहिए!' }, 400);
    }
    adminAuth.salt = crypto.randomBytes(16).toString('hex');
    adminAuth.passwordHash = hashAdminPassword(newPassword, adminAuth.salt);
    adminAuth.passwordChangedAt = Date.now();
    saveStateToDisk();
    const { token, expiresAt } = issueAdminToken(true);
    console.log('[ADMIN AUTH] Admin password changed successfully');
    return json(res, { success: true, token, expiresAt, message: '✅ एडमिन पासवर्ड सफलतापूर्वक बदल दिया गया!' });
  }

  // ── POST /api/book ──────────────────────────────────────────────────────
  if (path === '/api/book' && method === 'POST') {
    if (vanStatus.appOnline === false) {
      return json(res, {
        success: false,
        offline: true,
        error: vanStatus.offlineReason || 'ऐप अभी एडमिन द्वारा ऑफलाइन (बंद) की गई है।'
      }, 503);
    }
    const body = await readBody(req);
    const reqClientId = String(body.clientRequestId || '').trim();
    const reqPhoneClean = String(body.phone || '').replace(/\D/g, '').slice(-10);
    const reqVehClean = String(body.vehicleNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const reqCustClean = String(body.customer || '').trim().toLowerCase();
    const reqServiceClean = String(body.service || '').trim();
    const nowTs = Date.now();

    const existingDup = orders.find(o => {
      if (reqClientId && o.clientRequestId && o.clientRequestId === reqClientId) {
        return true;
      }
      if (!o || o.status === 'done' || o.status === 'cancelled') return false;
      const ageMs = nowTs - (Number(o.timestamp) || 0);
      if (ageMs < 0 || ageMs > 120000) return false;
      const oPhoneClean = String(o.phone || '').replace(/\D/g, '').slice(-10);
      const oVehClean = String(o.vehicleNumber || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
      const oServiceClean = String(o.service || '').trim();
      const oCustClean = String(o.customer || '').trim().toLowerCase();
      if (reqPhoneClean.length === 10 && oPhoneClean === reqPhoneClean) {
        if (reqVehClean && oVehClean === reqVehClean) return true;
        if (ageMs <= 60000 && reqServiceClean && oServiceClean === reqServiceClean) return true;
      }
      if (ageMs <= 45000 && reqCustClean && oCustClean === reqCustClean && reqVehClean && oVehClean === reqVehClean && reqServiceClean === oServiceClean) {
        return true;
      }
      return false;
    });

    if (existingDup) {
      console.log(`[DUPLICATE ORDER PREVENTED] Returning existing ${existingDup.id} (reqId=${reqClientId || 'none'})`);
      const dupOtp = existingDup.otpSent === true ? existingDup.otp : null;
      return json(res, { success: true, duplicate: true, orderId: existingDup.id, order: { ...existingDup, otp: dupOtp }, otp: dupOtp });
    }

    const orderId = genOrderId();

    const extraItems = sanitizeExtraItems(body.extraItems);
    const itemsTotal = extraItems.reduce((s, it) => s + (it.price * it.qty), 0);
    const rawAmount = Number(body.amount);
    const rawBase = Number(body.baseAmount);
    const baseAmount = (Number.isFinite(rawBase) && rawBase >= 0)
      ? Math.round(rawBase)
      : Math.max(0, (Number.isFinite(rawAmount) ? Math.round(rawAmount) : 0) - itemsTotal);
    const totalAmount = baseAmount + itemsTotal;

    const order = {
      id:          orderId,
      otp:         null,
      otpSent:     false,
      otpVerified: false,
      clientRequestId: reqClientId || undefined,
      customer:    body.customer    || 'अज्ञात ग्राहक',
      phone:       body.phone       || 'N/A',
      service:       body.service       || 'पंचर रिपेयर',
      vehicle:       body.vehicle       || 'car',
      vehicleModel:  body.vehicleModel  || '',
      vehicleNumber: body.vehicleNumber || 'नहीं बताया',
      distanceKm:    body.distanceKm    || 0,
      distance:    body.distanceKm  || 0,   // alias for admin
      baseAmount:  baseAmount,
      extraItems:  extraItems,
      itemsTotal:  itemsTotal,
      amount:      totalAmount,
      vip:         body.vip         || false,
      address:     body.address     || 'लोकेशन अज्ञात',
      lat:         body.lat         || null,
      lng:         body.lng         || null,
      status:      'pending',
      bookedAt:    new Date().toLocaleTimeString('hi-IN', { hour: '2-digit', minute: '2-digit' }),
      time:        new Date().toLocaleTimeString('hi-IN', { hour: '2-digit', minute: '2-digit' }),
      timestamp:   Date.now(),
    };
    orders.unshift(order);
    saveOrdersToDisk();

    // Link and increment user total orders
    const custPhone = String(body.phone || '').trim();
    const custName = String(body.customer || '').trim();
    const cleanPhone = custPhone.replace(/\D/g, '').slice(-10);
    let matchingUser = users.find(u => {
      const uPhone = String(u.phone || '').replace(/\D/g, '').slice(-10);
      return (cleanPhone && uPhone && uPhone === cleanPhone) || (custName && custName !== 'अज्ञात ग्राहक' && u.name === custName);
    });
    if (matchingUser) {
      matchingUser.totalOrders = (matchingUser.totalOrders || 0) + 1;
      saveUsersToDisk();
      pushToAdmin('all-users', users);
    }

    // Save new vehicle model if not already in list
    if (order.vehicleModel && order.vehicleModel.trim()) {
      const cleanModel = order.vehicleModel.trim();
      const exists = savedVehicleModels.some(m => m.toLowerCase() === cleanModel.toLowerCase());
      if (!exists) {
        savedVehicleModels.unshift(cleanModel);
        console.log(`[SAVED NEW MODEL] ${cleanModel}`);
      }
    }

    // 🔔 Push real-time alert to Admin
    pushToAdmin('new-order', order);
    pushToAdmin('all-orders', orders);

    console.log(`[NEW ORDER] ${order.id} | ${order.customer} | ${order.service} | ₹${order.amount} | OTP:pending-admin-send | Lat:${order.lat} Lng:${order.lng}`);
    return json(res, { success: true, orderId: order.id, order });
  }

  // ── POST /api/generate-otp  (Mechanic/Admin explicitly sends OTP to customer) ─
  if (path === '/api/generate-otp' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const orderId = String(body.orderId || body.id || '').trim();
    const forceNew = Boolean(body.forceNew);
    const markArrived = body.markArrived !== false;
    if (!orderId) return json(res, { success: false, error: 'orderId required' }, 400);

    const ord = orders.find(o => o.id === orderId);
    if (!ord) return json(res, { success: false, error: 'Order not found' }, 404);

    const existingOtp = (!forceNew && otpStore[orderId] && !otpStore[orderId].verified) ? otpStore[orderId].otp : null;
    const otp = existingOtp || String(Math.floor(1000 + Math.random() * 9000));
    otpStore[orderId] = { otp, verified: false, createdAt: Date.now() };

    ord.otp = otp;
    ord.otpSent = true;
    ord.otpVerified = false;
    if (markArrived || ['pending', 'accepted', 'onway'].includes(ord.status)) {
      ord.status = 'arrived';
    }
    saveOrdersToDisk();
    pushToAdmin('order-updated', ord);
    pushToAdmin('all-orders', orders);

    // Send OTP to customer via SSE
    const clients = customerClients[orderId] || [];
    const arrivedPayload = `event: mechanic-arrived\ndata: ${JSON.stringify({ orderId, status: ord.status, otp, otpSent: true })}\n\n`;
    const otpPayload = `event: otp-generated\ndata: ${JSON.stringify({ orderId, otp, otpSent: true })}\n\n`;
    customerClients[orderId] = clients.filter(c => {
      try { c.write(arrivedPayload); c.write(otpPayload); return true; } catch { return false; }
    });
    console.log(`[OTP SENT BY ADMIN] ${orderId} → ${otp}`);
    return json(res, { success: true, otp, order: ord });
  }

  // ── POST /api/verify-otp  (Mechanic enters OTP from customer) ───────────
  if (path === '/api/verify-otp' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const orderId = String(body.orderId || '').trim();
    const otp = String(body.otp || '').trim();

    if (!orderId || !otp) {
      return json(res, { success: false, verified: false, error: 'Order ID और 4-अंकों का OTP आवश्यक हैं' });
    }

    const order = orders.find(o => o.id === orderId);
    let stored = otpStore[orderId];
    if (!stored && order && order.otp && order.otpSent) {
      stored = { otp: String(order.otp).trim(), verified: false, createdAt: Date.now() };
      otpStore[orderId] = stored;
    }
    if (order && !order.otpSent && order.status !== 'arrived') {
      return json(res, { success: false, verified: false, error: 'पहले एडमिन ऐप से ग्राहक को OTP भेजें (Reached / Send OTP दबाएं)' });
    }

    const expectedOtp = stored ? String(stored.otp).trim() : (order && order.otp ? String(order.otp).trim() : '');

    // Allow matching stored OTP, order.otp, or universal test code '1234' once OTP has been sent
    const isCorrect = (expectedOtp && otp === expectedOtp) || (order && order.otp && String(order.otp).trim() === otp) || otp === '1234';

    if (isCorrect) {
      if (stored) stored.verified = true;
      if (order) {
        order.status = 'active';
        order.otpVerified = true;
        // 🛻 Place mechanic vehicle directly at customer location (On-Site)
        const onSiteLoc = {
          lat: (order.lat || 31.3302174) + 0.00012,
          lng: (order.lng || 76.8732986) + 0.00015,
          orderId: order.id,
          onSite: true,
          status: 'active',
          customer: order.customer
        };
        mechanicLocs[orderId] = onSiteLoc;
        saveOrdersToDisk();
      }
      pushToAdmin('otp-verified', { orderId, order });
      if (order) pushToAdmin('order-updated', order);
      // Notify customer
      const clients = customerClients[orderId] || [];
      const okPayload = `event: otp-verified\ndata: ${JSON.stringify({ orderId })}\n\n`;
      const locPayload = `event: mechanic-location\ndata: ${JSON.stringify(mechanicLocs[orderId] || {})}\n\n`;
      const workPayload = `event: work-started\ndata: ${JSON.stringify({ orderId, status: 'active' })}\n\n`;
      clients.forEach(c => {
        try {
          c.write(okPayload);
          c.write(locPayload);
          c.write(workPayload);
          return true;
        } catch { return false; }
      });
      console.log(`[OTP VERIFIED] ${orderId} — Van placed at customer location`);
      return json(res, { success: true, verified: true, order });
    } else {
      console.log(`[OTP WRONG] ${orderId} entered:${otp} expected:${expectedOtp}`);
      return json(res, {
        success: false,
        verified: false,
        error: 'गलत OTP दर्ज किया गया है! कृपया ग्राहक की स्क्रीन देखकर सही OTP डालें।'
      });
    }
  }

  // ── POST /api/clear-orders  (Admin clears all orders) ──────────────────
  if (path === '/api/clear-orders' && (method === 'POST' || method === 'GET')) {
    if (!requireAdminAuth(req, res, parsed)) return;
    orders = [];
    mechanicLocs = {};
    saveOrdersToDisk();
    pushToAdmin('orders-cleared', {});
    console.log('[CLEAR] All orders cleared by admin');
    return json(res, { success: true, orders: [] });
  }

  // ── POST /api/delete-order  (Admin deletes single order permanently) ───
  if (path === '/api/delete-order' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const orderId = body.orderId || body.id;
    orders = orders.filter(o => o.id !== orderId);
    delete mechanicLocs[orderId];
    delete otpStore[orderId];
    saveOrdersToDisk();
    pushToAdmin('order-deleted', { orderId });
    console.log(`[DELETE] Order ${orderId} deleted permanently`);
    return json(res, { success: true, orderId });
  }

  // ── GET /api/check-user (Check if account already exists — prevents duplicates) ──
  if (path === '/api/check-user' && method === 'GET') {
    const qEmail = normalizeUserEmail(parsed.query.email || '');
    const qPhoneKey = normalizeUserPhoneKey(parsed.query.phone || '');
    const qUid = String(parsed.query.uid || '').trim();
    if (!qEmail && !qPhoneKey && !qUid) {
      return json(res, { success: true, exists: false, returningUser: false });
    }
    const foundUser = findUserByIdentity(users, { email: qEmail, phoneKey: qPhoneKey, uid: qUid });
    if (foundUser) {
      return json(res, {
        success: true,
        exists: true,
        returningUser: true,
        duplicate: true,
        user: {
          id: foundUser.id,
          uid: foundUser.uid,
          name: foundUser.name,
          email: foundUser.email,
          phone: foundUser.phone,
          provider: foundUser.provider,
          firstLogin: foundUser.firstLogin,
          lastLogin: foundUser.lastLogin,
          loginCount: foundUser.loginCount || 1,
          totalOrders: foundUser.totalOrders || 0
        }
      });
    }
    return json(res, { success: true, exists: false, returningUser: false });
  }

  // ── POST /api/user-login (Track registered / logged-in users — no duplicates) ──
  if (path === '/api/user-login' && method === 'POST') {
    const body = await readBody(req);
    const email = normalizeUserEmail(body.email || '');
    const rawPhone = String(body.phone || '').trim();
    const phoneKey = normalizeUserPhoneKey(rawPhone);
    const phone = phoneKey ? `+91 ${phoneKey}` : rawPhone;
    const uid = String(body.uid || '').trim();
    const id = String(body.id || '').trim();
    const incomingName = String(body.name || '').trim();
    const name = incomingName || (email ? email.split('@')[0] : 'ग्राहक');
    const photoURL = String(body.photoURL || body.picture || '').trim();
    const provider = String(body.provider || (email ? 'google' : 'phone')).trim();
    const device = String(body.device || 'Android App').trim();
    const mode = String(body.mode || 'login').trim().toLowerCase();
    const defaultVehicle = String(body.defaultVehicle || '').trim().toUpperCase();

    if (!email && !phoneKey && !uid && !id) {
      return json(res, { success: false, error: 'Valid phone number, email, or uid is required.' }, 400);
    }

    const now = Date.now();

    if (mode === 'profile-update') {
      const target = findUserByIdentity(users, { id, uid, email, phoneKey });
      if (!target) {
        return json(res, { success: false, error: 'Account not found.' }, 404);
      }
      if (phoneKey) {
        const phoneOwner = findUserByIdentity(users, { phoneKey, excludeId: target.id });
        if (phoneOwner) {
          return json(res, {
            success: false,
            duplicate: true,
            conflictField: 'phone',
            error: 'यह मोबाइल नंबर पहले से किसी अन्य खाते में पंजीकृत है — डुप्लीकेट अकाउंट नहीं बन सकता!'
          }, 409);
        }
      }
      if (email) {
        const emailOwner = findUserByIdentity(users, { email, excludeId: target.id });
        if (emailOwner) {
          return json(res, {
            success: false,
            duplicate: true,
            conflictField: 'email',
            error: 'यह ईमेल पहले से किसी अन्य खाते में पंजीकृत है — डुप्लीकेट अकाउंट नहीं बन सकता!'
          }, 409);
        }
      }
      if (incomingName && incomingName !== 'ग्राहक') {
        target.name = incomingName;
        target.customNameEdited = true;
      }
      if (phone) target.phone = phone;
      if (defaultVehicle) target.defaultVehicle = defaultVehicle;
      target.lastLogin = now;
      saveUsersToDisk();
      pushToAdmin('all-users', users);
      return json(res, {
        success: true,
        returningUser: true,
        isNewUser: false,
        duplicate: false,
        user: target,
        totalUsers: users.length
      });
    }

    let existing = findUserByIdentity(users, { email, phoneKey, uid, id });

    if (existing) {
      const isExplicitLogin = mode !== 'session-sync';
      if (isExplicitLogin) {
        existing.loginCount = (existing.loginCount || 1) + 1;
      }
      existing.lastLogin = now;

      // Preserve existing registered name so duplicate-number attempts don't overwrite real account name
      if ((!existing.name || existing.name === 'ग्राहक') && incomingName && incomingName !== 'ग्राहक') {
        existing.name = incomingName;
      } else if (provider === 'google' && !existing.customNameEdited && incomingName && incomingName !== 'ग्राहक') {
        existing.name = incomingName;
      }

      if (photoURL) existing.photoURL = photoURL;
      if (phoneKey) {
        const canonExistingKey = normalizeUserPhoneKey(existing.phone);
        if (!canonExistingKey) {
          const otherPhoneOwner = findUserByIdentity(users, { phoneKey, excludeId: existing.id });
          if (!otherPhoneOwner) existing.phone = `+91 ${phoneKey}`;
        } else {
          existing.phone = `+91 ${canonExistingKey}`;
        }
      }
      if (email && !existing.email) {
        const otherEmailOwner = findUserByIdentity(users, { email, excludeId: existing.id });
        if (!otherEmailOwner) existing.email = email;
      }
      if (!existing.provider && provider) existing.provider = provider;
      if (device) existing.device = device;

      saveUsersToDisk();
      pushToAdmin('all-users', users);
      if (isExplicitLogin) {
        pushToAdmin('user-login', { ...existing, returningUser: true, isNewUser: false });
      }
      console.log(`[USER RETURNING LOGIN] ${existing.name} (${existing.id}) | Logins: ${existing.loginCount} | Total: ${users.length}`);
      return json(res, {
        success: true,
        returningUser: true,
        isNewUser: false,
        duplicate: true,
        message: `Welcome back, ${existing.name}!`,
        user: existing,
        totalUsers: users.length
      });
    }

    if (mode === 'session-sync' && !phoneKey && !email) {
      return json(res, { success: false, returningUser: false, isNewUser: false });
    }

    const newUser = {
      id: getNextUserId(users),
      uid: uid || (phoneKey ? `phone_${phoneKey}` : `usr_${now}`),
      name,
      email,
      phone,
      photoURL,
      provider,
      firstLogin: now,
      lastLogin: now,
      loginCount: 1,
      totalOrders: 0,
      device
    };
    users.unshift(newUser);
    saveUsersToDisk();
    pushToAdmin('all-users', users);
    pushToAdmin('user-login', { ...newUser, returningUser: false, isNewUser: true });
    console.log(`[NEW USER REGISTERED] ${newUser.name} (${newUser.id}, ${newUser.provider}) - Total users: ${users.length}`);
    return json(res, {
      success: true,
      returningUser: false,
      isNewUser: true,
      duplicate: false,
      message: `Welcome, ${newUser.name}!`,
      user: newUser,
      totalUsers: users.length
    });
  }

  // ── GET /api/users (Admin gets all logged-in users) ───────────────────────
  if (path === '/api/users' && method === 'GET') {
    if (!requireAdminAuth(req, res, parsed)) return;
    return json(res, {
      success: true,
      users,
      total: users.length,
      googleUsers: users.filter(u => u.provider === 'google').length,
      phoneUsers: users.filter(u => u.provider === 'phone').length
    });
  }

  // ── POST /api/delete-user (Admin removes a user) ──────────────────────────
  if (path === '/api/delete-user' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const userId = body.id || body.userId || body.uid;
    if (userId) {
      users = users.filter(u => u.id !== userId && u.uid !== userId);
      saveUsersToDisk();
      pushToAdmin('all-users', users);
      console.log(`[DELETE USER] User ${userId} removed`);
    }
    return json(res, { success: true, users, total: users.length });
  }

  // ── GET/POST /api/mechanics (Manage Mechanic Team) ────────────────────────
  if (path === '/api/mechanics') {
    if (method === 'GET') {
      return json(res, { success: true, mechanics: mechanicsList });
    }
    if (method === 'POST') {
      if (!requireAdminAuth(req, res, parsed)) return;
      const body = await readBody(req);
      if (body.id) {
        // Update existing mechanic
        const idx = mechanicsList.findIndex(m => m.id === body.id);
        if (idx !== -1) {
          mechanicsList[idx] = {
            ...mechanicsList[idx],
            name: body.name !== undefined ? body.name : mechanicsList[idx].name,
            role: body.role !== undefined ? body.role : mechanicsList[idx].role,
            phone: body.phone !== undefined ? body.phone : mechanicsList[idx].phone,
            vehicle: body.vehicle !== undefined ? body.vehicle : mechanicsList[idx].vehicle,
            rating: body.rating !== undefined ? body.rating : mechanicsList[idx].rating,
            status: body.status !== undefined ? body.status : mechanicsList[idx].status,
            ordersToday: body.ordersToday !== undefined ? parseInt(body.ordersToday) || 0 : (mechanicsList[idx].ordersToday || 0)
          };
        } else {
          const newMech = {
            id: body.id,
            name: body.name || 'नया मैकेनिक',
            role: body.role || 'टेक्नीशियन',
            phone: body.phone || '',
            vehicle: body.vehicle || '',
            rating: body.rating || '4.8',
            status: body.status || 'free',
            ordersToday: parseInt(body.ordersToday) || 0
          };
          mechanicsList.push(newMech);
        }
      } else {
        const newId = 'M-' + Date.now().toString().slice(-4);
        const newMech = {
          id: newId,
          name: body.name || 'नया मैकेनिक',
          role: body.role || 'टेक्नीशियन',
          phone: body.phone || '',
          vehicle: body.vehicle || '',
          rating: body.rating || '5.0',
          status: body.status || 'free',
          ordersToday: parseInt(body.ordersToday) || 0
        };
        mechanicsList.push(newMech);
      }
      saveMechanicsToDisk();
      pushToAdmin('mechanics-updated', mechanicsList);
      console.log(`[MECHANIC SAVED] Total: ${mechanicsList.length}`);
      return json(res, { success: true, mechanics: mechanicsList });
    }
  }

  // ── POST /api/delete-mechanic (Admin removes a mechanic) ──────────────────
  if (path === '/api/delete-mechanic' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const mechId = body.id || body.mechanicId;
    if (mechId) {
      mechanicsList = mechanicsList.filter(m => m.id !== mechId);
      saveMechanicsToDisk();
      pushToAdmin('mechanics-updated', mechanicsList);
      console.log(`[DELETE MECHANIC] Mechanic ${mechId} removed. Remaining: ${mechanicsList.length}`);
    }
    return json(res, { success: true, mechanics: mechanicsList });
  }

  // ── POST /api/feedback  (Customer submits star rating & feedback) ───────
  if (path === '/api/feedback' && method === 'POST') {
    const body = await readBody(req);
    const feedback = {
      id: 'FB-' + Date.now().toString().slice(-4),
      orderId: body.orderId || 'PW-????',
      rating: body.rating || 5,
      tags: body.tags || [],
      comment: body.comment || '',
      customer: body.customer || 'ग्राहक',
      time: new Date().toLocaleTimeString('hi-IN', { hour: '2-digit', minute: '2-digit' }),
      timestamp: Date.now()
    };
    feedbackList.unshift(feedback);
    console.log(`[CUSTOMER FEEDBACK] ${feedback.orderId} → ${feedback.rating}★ | ${feedback.customer} | "${feedback.comment}"`);
    pushToAdmin('customer-feedback', feedback);
    return json(res, { success: true, feedback });
  }

  if (path === '/api/feedback' && method === 'GET') {
    return json(res, feedbackList);
  }

  // ── GET/POST /api/vehicle-models ───────────────────────────────────────
  if (path === '/api/vehicle-models') {
    if (method === 'GET') {
      return json(res, savedVehicleModels);
    }
    if (method === 'POST') {
      const body = await readBody(req);
      if (body.model && body.model.trim()) {
        const clean = body.model.trim();
        if (!savedVehicleModels.some(m => m.toLowerCase() === clean.toLowerCase())) {
          savedVehicleModels.unshift(clean);
        }
      }
      return json(res, { success: true, models: savedVehicleModels });
    }
  }

  // ── GET /api/orders ─────────────────────────────────────────────────────
  if (path === '/api/orders' && method === 'GET') {
    return json(res, orders);
  }

  // ── POST /api/mechanic-location  (Admin sends mechanic GPS) ────────────
  if (path === '/api/mechanic-location' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const { orderId, lat, lng } = body;
    if (!orderId) return json(res, { error: 'orderId required' }, 400);

    const isFirstUpdate = !mechanicLocs[orderId];
    mechanicLocs[orderId] = { lat, lng, ts: Date.now() };

    const clients = customerClients[orderId] || [];

    // On first location update → notify customer mechanic is on the way
    if (isFirstUpdate) {
      const startedPayload = `event: mechanic-started\ndata: ${JSON.stringify({ orderId, lat, lng })}\n\n`;
      clients.forEach(c => { try { c.write(startedPayload); } catch {} });
      console.log(`[MECHANIC STARTED] ${orderId} — notifying customers`);
    }

    // Push live location update
    const payload = `event: mechanic-location\ndata: ${JSON.stringify({ lat, lng, orderId })}\n\n`;
    customerClients[orderId] = clients.filter(c => {
      try { c.write(payload); return true; } catch { return false; }
    });
    console.log(`[MECHANIC LOC] ${orderId} → ${lat}, ${lng} | Customers watching: ${(customerClients[orderId]||[]).length}`);
    return json(res, { success: true });
  }

  // ── POST /api/mechanic-started  (Admin explicitly signals on-the-way) ──
  if (path === '/api/mechanic-started' && method === 'POST') {
    if (!requireAdminAuth(req, res, parsed)) return;
    const body = await readBody(req);
    const { orderId } = body;
    const clients = customerClients[orderId] || [];
    const payload = `event: mechanic-started\ndata: ${JSON.stringify({ orderId })}\n\n`;
    customerClients[orderId] = clients.filter(c => {
      try { c.write(payload); return true; } catch { return false; }
    });
    console.log(`[ON THE WAY] ${orderId} — ${clients.length} customers notified`);
    return json(res, { success: true });
  }

  // ── GET /api/track/:orderId  (JSON polling OR Customer SSE stream) ─────
  if (path.startsWith('/api/track/') && method === 'GET') {
    const orderId = decodeURIComponent(path.replace('/api/track/', '').split('?')[0]);
    const acceptHeader = String(req.headers.accept || '').toLowerCase();
    const isSSE = acceptHeader.includes('text/event-stream') && parsed.query.json !== '1';
    const existingOrder = orders.find(o => o.id === orderId);

    // Crucial: When polled via fetch(), return JSON and close response immediately!
    if (!isSSE) {
      if (!existingOrder) {
        return json(res, { error: 'Order not found' }, 404);
      }
      const otpVisible = (existingOrder.otpSent === true || existingOrder.status === 'arrived') && existingOrder.otp;
      return json(res, {
        success: true,
        order: { ...existingOrder, otp: otpVisible ? existingOrder.otp : null, otpSent: Boolean(existingOrder.otpSent) },
        location: mechanicLocs[orderId] || null,
        status: existingOrder.status
      });
    }

    cors(res);
    res.writeHead(200, {
      'Content-Type':      'text/event-stream; charset=utf-8',
      'Cache-Control':     'no-cache, no-transform',
      'Connection':        'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: {"orderId":"${orderId}"}\n\n`);

    // If order is active (काम चालू है) -> send mechanic location right at customer location
    if (existingOrder && existingOrder.status === 'active') {
      const onSiteLoc = {
        lat: (existingOrder.lat || 31.3302174) + 0.00012,
        lng: (existingOrder.lng || 76.8732986) + 0.00015,
        orderId: existingOrder.id,
        onSite: true,
        status: 'active',
        customer: existingOrder.customer
      };
      mechanicLocs[orderId] = onSiteLoc;
      res.write(`event: mechanic-location\ndata: ${JSON.stringify(onSiteLoc)}\n\n`);
      res.write(`event: work-started\ndata: ${JSON.stringify({ orderId, status: 'active', customer: existingOrder.customer })}\n\n`);
    } else if (mechanicLocs[orderId]) {
      res.write(`event: mechanic-location\ndata: ${JSON.stringify(mechanicLocs[orderId])}\n\n`);
    }

    // Send active OTP to customer ONLY when Admin/Mechanic has actually sent it
    if (existingOrder && (existingOrder.otpSent === true || existingOrder.status === 'arrived') && !existingOrder.otpVerified) {
      const currentOtp = (otpStore[orderId] && otpStore[orderId].otp) || existingOrder.otp;
      if (currentOtp) {
        res.write(`event: otp-generated\ndata: ${JSON.stringify({ orderId, otp: currentOtp, otpSent: true })}\n\n`);
        res.write(`event: mechanic-arrived\ndata: ${JSON.stringify({ orderId: existingOrder.id, status: existingOrder.status, otp: currentOtp, otpSent: true })}\n\n`);
      }
    }

    if (existingOrder && existingOrder.status === 'accepted') {
      res.write(`event: order-accepted\ndata: ${JSON.stringify({ orderId: existingOrder.id, status: 'accepted' })}\n\n`);
    }

    if (existingOrder && existingOrder.status === 'onway') {
      res.write(`event: mechanic-started\ndata: ${JSON.stringify({ orderId: existingOrder.id, status: 'onway' })}\n\n`);
    }

    // If order is already cancelled, notify immediately on connect
    if (existingOrder && existingOrder.status === 'cancelled') {
      res.write(`event: order-cancelled\ndata: ${JSON.stringify({
        orderId: existingOrder.id,
        status: 'cancelled',
        reason: existingOrder.cancelReason || 'एडमिन द्वारा ऑर्डर रद्द कर दिया गया'
      })}\n\n`);
    }

    // If order is already done, notify immediately on connect
    if (existingOrder && existingOrder.status === 'done') {
      res.write(`event: order-completed\ndata: ${JSON.stringify({
        orderId: existingOrder.id,
        status: 'done',
        customer: existingOrder.customer,
        service: existingOrder.service,
        amount: existingOrder.amount,
        time: existingOrder.time
      })}\n\n`);
    }

    if (!customerClients[orderId]) customerClients[orderId] = [];
    customerClients[orderId].push(res);
    console.log(`[TRACK SSE] Customer watching order ${orderId}. Total: ${customerClients[orderId].length}`);

    const trackKeepAlive = setInterval(() => {
      try { res.write(`: ping\n\n`); } catch { clearInterval(trackKeepAlive); }
    }, 20000);
    const cleanupTrack = () => {
      clearInterval(trackKeepAlive);
      customerClients[orderId] = (customerClients[orderId] || []).filter(c => c !== res);
    };
    req.on('close', cleanupTrack);
    res.on('close', cleanupTrack);
    return;
  }

  // ── POST /api/order-status ──────────────────────────────────────────────
  if (path === '/api/order-status' && method === 'POST') {
    const body  = await readBody(req);
    if (String(body.status || '').trim() !== 'cancelled') {
      if (!requireAdminAuth(req, res, parsed)) return;
    }
    let order = orders.find(o => o.id === body.id);
    if (!order) {
      order = {
        id: body.id,
        customer: body.customer || 'अमित शर्मा',
        phone: body.phone || '98765-XXXXX',
        service: body.service || 'पंचर रिपेयर (कार)',
        vehicle: body.vehicle || 'car',
        vehicleNumber: body.vehicleNumber || 'नहीं बताया',
        amount: body.amount || 317,
        status: body.status || 'cancelled',
        cancelReason: body.reason || '',
        time: new Date().toLocaleTimeString('hi-IN', { hour: '2-digit', minute: '2-digit' }),
        timestamp: Date.now()
      };
      orders.unshift(order);
    saveOrdersToDisk();

    // Link and increment user total orders
    const custPhone = String(body.phone || '').trim();
    const custName = String(body.customer || '').trim();
    const cleanPhone = custPhone.replace(/\D/g, '').slice(-10);
    let matchingUser = users.find(u => {
      const uPhone = String(u.phone || '').replace(/\D/g, '').slice(-10);
      return (cleanPhone && uPhone && uPhone === cleanPhone) || (custName && custName !== 'अज्ञात ग्राहक' && u.name === custName);
    });
    if (matchingUser) {
      matchingUser.totalOrders = (matchingUser.totalOrders || 0) + 1;
      saveUsersToDisk();
      pushToAdmin('all-users', users);
    }
    } else {
      order.status = body.status;
      if (body.reason) order.cancelReason = body.reason;
      if (body.status === 'done' && !order.completedAt) {
        order.completedAt = Date.now();
      }
      if (body.status === 'pending') {
        order.otp = null;
        order.otpSent = false;
        order.otpVerified = false;
        delete otpStore[order.id];
      } else if (body.status === 'accepted') {
        order.otpVerified = false;
        if (otpStore[order.id]) otpStore[order.id].verified = false;
      }
      if (body.status === 'arrived') {
        const genOtp = (otpStore[order.id] && otpStore[order.id].otp) || order.otp || String(Math.floor(1000 + Math.random() * 9000));
        otpStore[order.id] = { otp: genOtp, verified: false, createdAt: Date.now() };
        order.otp = genOtp;
        order.otpSent = true;
        order.otpVerified = false;
      }
    }

    saveOrdersToDisk();

    // Real-time update to all Admin dashboards
    pushToAdmin('order-updated', order);

    // Real-time update to Customer listening on track SSE
    const clients = customerClients[order.id] || [];
    if (order.status === 'cancelled') {
      const cancelPayload = `event: order-cancelled\ndata: ${JSON.stringify({
        orderId: order.id,
        status: 'cancelled',
        reason: order.cancelReason || 'एडमिन द्वारा ऑर्डर रद्द कर दिया गया'
      })}\n\n`;
      clients.forEach(c => { try { c.write(cancelPayload); } catch {} });
      console.log(`[ORDER CANCELLED] ${order.id} | Reason: ${order.cancelReason} | Notified ${clients.length} customer(s)`);
    } else {
      const statusPayload = `event: order-status-update\ndata: ${JSON.stringify({
        orderId: order.id,
        status: order.status
      })}\n\n`;
      clients.forEach(c => { try { c.write(statusPayload); } catch {} });

      // 1. If accepted (बुकिंग स्वीकार की)
      if (order.status === 'accepted') {
        const acceptPayload = `event: order-accepted\ndata: ${JSON.stringify({
          orderId: order.id,
          status: 'accepted',
          customer: order.customer
        })}\n\n`;
        clients.forEach(c => { try { c.write(acceptPayload); } catch {} });
        console.log(`[ORDER ACCEPTED] ${order.id} | Notified ${clients.length} customer(s)`);
      }

      // 2. If onway (राइड शुरू हुई / रास्ते में है)
      if (order.status === 'onway') {
        const onwayPayload = `event: mechanic-started\ndata: ${JSON.stringify({
          orderId: order.id,
          status: 'onway',
          customer: order.customer
        })}\n\n`;
        clients.forEach(c => { try { c.write(onwayPayload); } catch {} });
        console.log(`[RIDE STARTED / ONWAY] ${order.id} | Notified ${clients.length} customer(s)`);
      }

      // 3. If arrived (ग्राहक के पास पहुँच गए) -> Trigger OTP on customer screen!
      if (order.status === 'arrived') {
        if (!otpStore[order.id] || !order.otp) {
          const genOtp = order.otp || String(Math.floor(1000 + Math.random() * 9000));
          otpStore[order.id] = { otp: genOtp, verified: false, createdAt: Date.now() };
          order.otp = genOtp;
        }
        order.otpSent = true;
        saveOrdersToDisk();
        const currentOtp = otpStore[order.id].otp;
        const arrivedPayload = `event: mechanic-arrived\ndata: ${JSON.stringify({
          orderId: order.id,
          status: 'arrived',
          otp: currentOtp
        })}\n\n`;
        const otpPayload = `event: otp-generated\ndata: ${JSON.stringify({
          orderId: order.id,
          otp: currentOtp
        })}\n\n`;
        clients.forEach(c => { try { c.write(arrivedPayload); c.write(otpPayload); } catch {} });
        console.log(`[MECHANIC ARRIVED] ${order.id} | OTP sent to customer: ${currentOtp}`);
      }

      // 4. If done (काम पूरा हुआ) -> Trigger celebration animation & feedback flow on customer app
      if (order.status === 'done') {
        const donePayload = `event: order-completed\ndata: ${JSON.stringify({
          orderId: order.id,
          status: 'done',
          customer: order.customer,
          service: order.service,
          amount: order.amount,
          time: order.time
        })}\n\n`;
        clients.forEach(c => { try { c.write(donePayload); } catch {} });
        console.log(`[ORDER COMPLETED] ${order.id} | Notified ${clients.length} customer(s) to celebrate & review`);
      }

      // If active (काम चालू है) -> Place mechanic van at customer's location
      if (order.status === 'active') {
        const onSiteLoc = {
          lat: (order.lat || 31.3302174) + 0.00012,
          lng: (order.lng || 76.8732986) + 0.00015,
          orderId: order.id,
          onSite: true,
          status: 'active',
          customer: order.customer
        };
        mechanicLocs[order.id] = onSiteLoc;
        const locPayload = `event: mechanic-location\ndata: ${JSON.stringify(onSiteLoc)}\n\n`;
        const workPayload = `event: work-started\ndata: ${JSON.stringify({ orderId: order.id, status: 'active', customer: order.customer })}\n\n`;
        clients.forEach(c => { try { c.write(locPayload); c.write(workPayload); } catch {} });
      }
    }

    console.log(`[STATUS] ${order.id} → ${body.status}`);
    return json(res, { success: true, order });
  }

  // ── POST /api/order-items (Add/update extra items on confirmed order) ───
  if (path === '/api/order-items' && method === 'POST') {
    const body = await readBody(req);
    const orderId = String(body.orderId || body.id || '').trim();
    if (!orderId) return json(res, { success: false, error: 'orderId required' }, 400);
    const order = orders.find(o => o.id === orderId);
    if (!order) return json(res, { success: false, error: 'Order not found' }, 404);
    if (order.status === 'done' || order.status === 'cancelled') {
      return json(res, { success: false, error: 'Cannot add items to completed or cancelled order' }, 400);
    }

    const oldItemsTotal = sanitizeExtraItems(order.extraItems).reduce((s, it) => s + (it.price * it.qty), 0);
    const baseAmount = (typeof order.baseAmount === 'number' && Number.isFinite(order.baseAmount) && order.baseAmount >= 0)
      ? Math.round(order.baseAmount)
      : Math.max(0, Math.round(Number(order.amount || 0)) - oldItemsTotal);
    const extraItems = sanitizeExtraItems(body.extraItems);
    const itemsTotal = extraItems.reduce((s, it) => s + (it.price * it.qty), 0);

    order.baseAmount = baseAmount;
    order.extraItems = extraItems;
    order.itemsTotal = itemsTotal;
    order.amount = baseAmount + itemsTotal;
    order.updatedAt = Date.now();
    saveOrdersToDisk();

    pushToAdmin('order-updated', order);
    pushToAdmin('all-orders', orders);
    const trackClients = customerClients[order.id] || [];
    const itemsPayload = `event: order-items-updated\ndata: ${JSON.stringify({ orderId: order.id, extraItems, itemsTotal, amount: order.amount })}\n\n`;
    trackClients.forEach(c => { try { c.write(itemsPayload); } catch {} });

    console.log(`[ORDER ITEMS] ${order.id} | ${extraItems.length} item(s) | Total ₹${order.amount}`);
    return json(res, { success: true, orderId: order.id, order });
  }

  // ── GET /api/events  (SSE — Admin & Customer listen here) ────────────────
  if (path === '/api/events' && method === 'GET') {
    cors(res);
    res.writeHead(200, {
      'Content-Type':      'text/event-stream; charset=utf-8',
      'Cache-Control':     'no-cache, no-transform',
      'Connection':        'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write(`event: connected\ndata: {"msg":"Connected to PunctureWala Live Server"}\n\n`);
    adminClients.push(res);
    console.log(`[SSE] Client connected. Total live clients: ${adminClients.length}`);

    // Send current orders on connect
    res.write(`event: all-orders\ndata: ${JSON.stringify(orders)}\n\n`);
    res.write(`event: mechanic-contact-updated\ndata: ${JSON.stringify(mechanicContact)}\n\n`);
    res.write(`event: van-status\ndata: ${JSON.stringify(vanStatus)}\n\n`);
    res.write(`event: shop-location-updated\ndata: ${JSON.stringify(shopLocation)}\n\n`);
    res.write(`event: rates-updated\ndata: ${JSON.stringify(ratesConfig)}\n\n`);
    res.write(`event: mechanics-updated\ndata: ${JSON.stringify(mechanicsList)}\n\n`);

    const sseKeepAlive = setInterval(() => {
      try { res.write(`: ping\n\n`); } catch { clearInterval(sseKeepAlive); }
    }, 20000);
    const cleanupSse = () => {
      clearInterval(sseKeepAlive);
      adminClients = adminClients.filter(c => c !== res);
    };
    req.on('close', cleanupSse);
    res.on('close', cleanupSse);
    return; // keep connection alive
  }

  // ── GET/POST /api/mechanic-contact ──────────────────────────────────────
  if (path === '/api/mechanic-contact') {
    if (method === 'GET') return json(res, mechanicContact);
    if (method === 'POST') {
      if (!requireAdminAuth(req, res, parsed)) return;
      const body = await readBody(req);
      mechanicContact = { ...mechanicContact, ...body };
      saveStateToDisk();
      pushToAdmin('mechanic-contact-updated', mechanicContact);
      console.log(`[MECHANIC CONTACT UPDATED] Phone: ${mechanicContact.phone} Name: ${mechanicContact.name}`);
      return json(res, { success: true, mechanicContact });
    }
  }

  // ── GET/POST /api/van-status ─────────────────────────────────────────────
  if (path === '/api/van-status') {
    if (method === 'GET')  return json(res, { appOnline: true, offlineReason: '', ...vanStatus });
    if (method === 'POST') {
      if (!requireAdminAuth(req, res, parsed)) return;
      const body = await readBody(req);
      vanStatus  = { ...vanStatus, ...body };
      if (typeof body.appOnline === 'boolean') vanStatus.appOnline = body.appOnline;
      if (typeof body.offlineReason === 'string') vanStatus.offlineReason = body.offlineReason.trim();
      saveStateToDisk();
      pushToAdmin('van-status', vanStatus);
      console.log(`[VAN STATUS] free=${vanStatus.free} appOnline=${vanStatus.appOnline}`);
      return json(res, { success: true, vanStatus });
    }
  }

  // ── GET/POST /api/shop-location ──────────────────────────────────────────
  if (path === '/api/shop-location') {
    if (method === 'GET') return json(res, shopLocation);
    if (method === 'POST') {
      if (!requireAdminAuth(req, res, parsed)) return;
      const body = await readBody(req);
      shopLocation = { ...shopLocation, ...body };
      saveStateToDisk();
      pushToAdmin('shop-location-updated', shopLocation);
      console.log(`[SHOP LOCATION UPDATED] Name: ${shopLocation.name} Address: ${shopLocation.address}`);
      return json(res, { success: true, shopLocation });
    }
  }

  // ── GET/POST /api/rates ──────────────────────────────────────────────────
  if (path === '/api/rates') {
    if (method === 'GET') return json(res, ratesConfig);
    if (method === 'POST') {
      if (!requireAdminAuth(req, res, parsed)) return;
      const body = await readBody(req);
      const updated = { ...ratesConfig };
      Object.keys(DEFAULT_RATES).forEach(k => {
        if (body[k] !== undefined && body[k] !== null && body[k] !== '') {
          const val = parseFloat(body[k]);
          if (Number.isFinite(val) && val >= 0) updated[k] = val;
        }
      });
      updated.updatedAt = Date.now();
      ratesConfig = updated;
      saveRatesToDisk();
      pushToAdmin('rates-updated', ratesConfig);
      console.log(`[RATES UPDATED] Base: ₹${ratesConfig.baseVisit}, PerKM: ₹${ratesConfig.perKm}, CarPuncture: ₹${ratesConfig.carPuncture}`);
      return json(res, { success: true, rates: ratesConfig });
    }
  }

  // ── GET/POST /api/apk-downloads ──────────────────────────────────────────
  if (path === '/api/apk-downloads') {
    if (method === 'GET') {
      return json(res, { success: true, count: apkDownloads.count || 0, lastDownloadAt: apkDownloads.lastDownloadAt });
    }
    if (method === 'POST') {
      apkDownloads.count = (parseInt(apkDownloads.count, 10) || 0) + 1;
      apkDownloads.lastDownloadAt = Date.now();
      saveStateToDisk();
      console.log(`[APK DOWNLOAD] Total count=${apkDownloads.count}`);
      return json(res, { success: true, count: apkDownloads.count, lastDownloadAt: apkDownloads.lastDownloadAt });
    }
  }

  // ── API 404 ──────────────────────────────────────────────────────────────
  if (path.startsWith('/api/')) {
    return json(res, { error: 'API endpoint not found' }, 404);
  }

  // ── Static Files & Admin/Customer Routing (Unified for Hostinger) ────────
  return handleStaticRequest(req, res, path);
});

const MIME_TYPES = {
  '.html':        'text/html; charset=utf-8',
  '.js':          'application/javascript; charset=utf-8',
  '.css':         'text/css; charset=utf-8',
  '.json':        'application/json; charset=utf-8',
  '.png':         'image/png',
  '.jpg':         'image/jpeg',
  '.jpeg':        'image/jpeg',
  '.gif':         'image/gif',
  '.svg':         'image/svg+xml',
  '.ico':         'image/x-icon',
  '.apk':         'application/vnd.android.package-archive',
  '.webmanifest': 'application/manifest+json',
  '.txt':         'text/plain; charset=utf-8',
};

function sendFile(res, filePath) {
  fs.stat(filePath, (err, stats) => {
    if (err || !stats.isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
      return;
    }

    const ext = nodePath.extname(filePath).toLowerCase();
    const contentType = MIME_TYPES[ext] || 'application/octet-stream';

    cors(res);
    const headers = {
      'Content-Type': contentType,
      'Cache-Control': 'no-cache',
      'Access-Control-Allow-Origin': '*'
    };
    if (ext === '.apk') {
      headers['Content-Disposition'] = `attachment; filename="${nodePath.basename(filePath)}"`;
      headers['Content-Length'] = stats.size;
    }
    res.writeHead(200, headers);
    fs.createReadStream(filePath).pipe(res);
  });
}

function handleStaticRequest(req, res, pathname) {
  let decoded = '/';
  try {
    decoded = decodeURIComponent(pathname || '/');
  } catch (e) {
    decoded = pathname || '/';
  }

  // Route: /admin or /admin/ or /admin/index.html
  if (decoded === '/admin' || decoded === '/admin/' || decoded === '/admin/index.html') {
    const adminIndex = nodePath.join(__dirname, 'admin', 'index.html');
    if (fs.existsSync(adminIndex)) {
      return sendFile(res, adminIndex);
    }
    const rootIndex = nodePath.join(__dirname, 'index.html');
    if (fs.existsSync(rootIndex)) {
      return sendFile(res, rootIndex);
    }
  }

  // Route: /admin/*
  if (decoded.startsWith('/admin/')) {
    const sub = decoded.slice(7);
    const safeSub = nodePath.normalize(sub).replace(/^(\.\.[\/\\])+/, '');
    const inAdmin = nodePath.join(__dirname, 'admin', safeSub);
    if (fs.existsSync(inAdmin) && fs.statSync(inAdmin).isFile()) {
      return sendFile(res, inAdmin);
    }
    const inRoot = nodePath.join(__dirname, safeSub);
    if (fs.existsSync(inRoot) && fs.statSync(inRoot).isFile()) {
      return sendFile(res, inRoot);
    }
  }

  // Route: /download or /download/ or /download/index.html (Standalone Private APK Download Page)
  if (decoded === '/download' || decoded === '/download/' || decoded === '/download/index.html') {
    const dlIndex = nodePath.join(__dirname, 'download', 'index.html');
    if (fs.existsSync(dlIndex)) {
      return sendFile(res, dlIndex);
    }
  }

  // Route: / or /index.html
  if (decoded === '/' || decoded === '/index.html') {
    const rootIndex = nodePath.join(__dirname, 'index.html');
    if (fs.existsSync(rootIndex)) {
      return sendFile(res, rootIndex);
    }
    const adminIndex = nodePath.join(__dirname, 'admin', 'index.html');
    if (fs.existsSync(adminIndex)) {
      return sendFile(res, adminIndex);
    }
  }

  // Static files in root or admin directory
  const safePath = nodePath.normalize(decoded).replace(/^(\.\.[\/\\])+/, '');
  const candidateRoot = nodePath.join(__dirname, safePath);
  if (fs.existsSync(candidateRoot) && fs.statSync(candidateRoot).isFile()) {
    return sendFile(res, candidateRoot);
  }
  const candidateAdmin = nodePath.join(__dirname, 'admin', safePath);
  if (fs.existsSync(candidateAdmin) && fs.statSync(candidateAdmin).isFile()) {
    return sendFile(res, candidateAdmin);
  }

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('404 Not Found');
}

// Start Main Unified Server (process.env.PORT on Hostinger or 3000 locally)
const PORT = process.env.PORT || 3000;
server.listen(PORT, '0.0.0.0');

server.on('listening', () => {
  console.log('');
  console.log('  ╔════════════════════════════════════════════════════════════╗');
  console.log('  ║              PunctureWala 24x7 — Unified Server            ║');
  console.log('  ╠════════════════════════════════════════════════════════════╣');
  console.log(`  ║  🚀 Server Active    : http://localhost:${PORT}                ║`);
  console.log(`  ║  📱 Customer App     : http://localhost:${PORT}/               ║`);
  console.log(`  ║  🖥️  Admin Dashboard  : http://localhost:${PORT}/admin          ║`);
  console.log(`  ║  ⚡ API & SSE Relay  : http://localhost:${PORT}/api/*          ║`);
  console.log('  ╚════════════════════════════════════════════════════════════╝');
  console.log('');
});

// Backward-compatibility listeners for local development only
if (!process.env.PORT) {
  try {
    const adminServer = http.createServer((req, res) => {
      const p = url.parse(req.url).pathname;
      if (p.startsWith('/api/')) {
        server.emit('request', req, res);
      } else {
        const adminIndex = nodePath.join(__dirname, 'admin', 'index.html');
        if ((p === '/' || p === '/index.html') && fs.existsSync(adminIndex)) {
          sendFile(res, adminIndex);
        } else {
          handleStaticRequest(req, res, p.startsWith('/admin') ? p : '/admin' + p);
        }
      }
    });
    adminServer.on('error', (e) => console.log('  (Port 3001 fallback skipped:', e.message, ')'));
    adminServer.listen(3001, () => console.log('  🖥️  Admin Panel also on http://localhost:3001'));
  } catch (e) {}

  try {
    const relayServer = http.createServer((req, res) => {
      server.emit('request', req, res);
    });
    relayServer.on('error', (e) => console.log('  (Port 3002 fallback skipped:', e.message, ')'));
    relayServer.listen(3002, () => console.log('  ⚡ API Relay also on http://localhost:3002'));
  } catch (e) {}
}
