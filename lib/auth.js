'use strict';

/**
 * 白名單制使用者驗證、工作階段與個人化設定引擎（lib/auth.js）
 * ============================================================
 * - 零外部依賴，全部採用 Node.js 內建 crypto（scrypt + HMAC-SHA256）
 * - 嚴格白名單制（不開放公開註冊），支援 admin / member 兩級角色
 * - 本機（localhost / 127.0.0.1）預設自動以管理員身分免登入進入
 * - 支援 Render 環境變數 AUTH_USERS_SEED / ADMIN_PASSWORD 持久化種子名單
 * - 依每位使用者提供個人化設定檔（資金風控、預設策略池、介面模式、模組權限、Telegram chatId）
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const COOKIE_NAME = 'sa_session';
const LOGOUT_COOKIE = 'sa_local_logout';
const SESSION_TTL_MS = 7 * 24 * 3600 * 1000;
const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;

const DEFAULT_MODULES = {
  detail: true,
  screen: true,
  macro: true,
  rrg: true,
  watchlist: true,
};

function defaultProfile(overrides = {}) {
  const mods = Object.assign({}, DEFAULT_MODULES, (overrides && overrides.modules) || {});
  const eq = Number(overrides.equity);
  const rp = Number(overrides.riskPct);
  return {
    equity: Number.isFinite(eq) && eq >= 1000 ? Math.round(eq) : 100000,
    riskPct: Number.isFinite(rp) && rp >= 0.1 && rp <= 10 ? Number(rp.toFixed(2)) : 1,
    defaultMarket: overrides.defaultMarket === 'hk' ? 'hk' : 'us',
    defaultPool: ['trend', 'oversold', 'value'].includes(overrides.defaultPool) ? overrides.defaultPool : 'trend',
    uiMode: overrides.uiMode === 'pro' ? 'pro' : 'compact',
    modules: {
      detail: mods.detail !== false,
      screen: mods.screen !== false,
      macro: mods.macro !== false,
      rrg: mods.rrg !== false,
      watchlist: mods.watchlist !== false,
    },
    telegramChatId: String(overrides.telegramChatId || '').trim().slice(0, 40),
    note: String(overrides.note || '').trim().slice(0, 160),
  };
}

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(String(password), salt, 32).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hex] = parts;
  try {
    const derived = crypto.scryptSync(String(password), salt, 32);
    const expected = Buffer.from(hex, 'hex');
    if (derived.length !== expected.length) return false;
    return crypto.timingSafeEqual(derived, expected);
  } catch {
    return false;
  }
}

function parseCookies(header) {
  const out = {};
  if (!header || typeof header !== 'string') return out;
  for (const part of header.split(';')) {
    const idx = part.indexOf('=');
    if (idx < 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  }
  return out;
}

function b64uEncode(str) {
  return Buffer.from(str, 'utf8').toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

function b64uDecode(str) {
  const pad = str.length % 4 === 0 ? '' : '='.repeat(4 - (str.length % 4));
  return Buffer.from(str.replace(/-/g, '+').replace(/_/g, '/') + pad, 'base64').toString('utf8');
}

function parseSeedEnv(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  if (s.startsWith('[')) {
    try {
      const arr = JSON.parse(s);
      return Array.isArray(arr) ? arr : [];
    } catch { return []; }
  }
  // 簡易格式：admin:pass123:admin;alice:pass456:member
  return s.split(/[;\n]+/).map((line) => {
    const [username, password, role, displayName] = line.trim().split(':');
    if (!username || !password) return null;
    return { username: username.trim(), password: password.trim(), role: (role || 'member').trim(), displayName: (displayName || username).trim() };
  }).filter(Boolean);
}

function sanitizeUser(u) {
  if (!u) return null;
  return {
    username: u.username,
    displayName: u.displayName || u.username,
    role: u.role === 'admin' ? 'admin' : 'member',
    enabled: u.enabled !== false,
    profile: defaultProfile(u.profile || {}),
    createdAt: u.createdAt || null,
    updatedAt: u.updatedAt || null,
  };
}

function createAuthStore(opts = {}) {
  const dataDir = opts.dataDir || path.join(__dirname, '..', 'data');
  const filePath = opts.filePath === null ? null : (opts.filePath || path.join(dataDir, 'users.json'));
  const secretPath = opts.filePath === null ? null : path.join(dataDir, 'auth-secret.txt');

  // 1) Session 簽章密鑰
  let secret = opts.secret || process.env.AUTH_SECRET || '';
  if (!secret && secretPath) {
    try {
      if (fs.existsSync(secretPath)) secret = fs.readFileSync(secretPath, 'utf8').trim();
    } catch {}
    if (!secret) {
      secret = crypto.randomBytes(32).toString('hex');
      try {
        fs.mkdirSync(path.dirname(secretPath), { recursive: true });
        fs.writeFileSync(secretPath, secret, 'utf8');
      } catch {}
    }
  }
  if (!secret) secret = crypto.randomBytes(32).toString('hex');

  // 2) 載入與初始化白名單
  const users = new Map();
  const failTracker = new Map(); // ip -> { count, resetAt }

  function save() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true });
      const payload = { version: 1, updatedAt: new Date().toISOString(), users: Array.from(users.values()) };
      const tmp = `${filePath}.tmp`;
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2), 'utf8');
      fs.renameSync(tmp, filePath);
    } catch (e) {
      console.warn('[auth] 寫入 users.json 失敗:', e.message);
    }
  }

  function load() {
    if (filePath && fs.existsSync(filePath)) {
      try {
        const raw = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        const list = Array.isArray(raw && raw.users) ? raw.users : [];
        for (const u of list) {
          if (u && u.username && USERNAME_RE.test(u.username)) {
            users.set(u.username.toLowerCase(), Object.assign({}, u, {
              username: u.username.toLowerCase(),
              profile: defaultProfile(u.profile || {}),
            }));
          }
        }
      } catch (e) {
        console.warn('[auth] 讀取 users.json 失敗:', e.message);
      }
    }

    // 套用環境變數種子（AUTH_USERS_SEED 與 ADMIN_PASSWORD）
    const seeds = parseSeedEnv(opts.seedEnv !== undefined ? opts.seedEnv : process.env.AUTH_USERS_SEED);
    let dirty = false;
    for (const s of seeds) {
      const uname = String(s.username || '').trim().toLowerCase();
      if (!USERNAME_RE.test(uname) || !s.password) continue;
      if (!users.has(uname)) {
        const now = new Date().toISOString();
        users.set(uname, {
          username: uname,
          displayName: String(s.displayName || uname).trim(),
          role: s.role === 'admin' ? 'admin' : 'member',
          enabled: s.enabled !== false,
          passwordHash: hashPassword(s.password),
          profile: defaultProfile(s.profile || {}),
          createdAt: now,
          updatedAt: now,
        });
        dirty = true;
      }
    }

    const adminPass = opts.adminPassword !== undefined ? opts.adminPassword : process.env.ADMIN_PASSWORD;
    if (adminPass && !users.has('admin')) {
      const now = new Date().toISOString();
      users.set('admin', {
        username: 'admin',
        displayName: '管理員',
        role: 'admin',
        enabled: true,
        passwordHash: hashPassword(adminPass),
        profile: defaultProfile({ uiMode: 'pro' }),
        createdAt: now,
        updatedAt: now,
      });
      dirty = true;
    }

    // 若名單仍為空，建立預設 admin 帳號（提示首次上線後修改密碼）
    if (users.size === 0) {
      const now = new Date().toISOString();
      users.set('admin', {
        username: 'admin',
        displayName: '管理員',
        role: 'admin',
        enabled: true,
        passwordHash: hashPassword('admin1234'),
        profile: defaultProfile({ uiMode: 'pro' }),
        createdAt: now,
        updatedAt: now,
      });
      dirty = true;
    }

    if (dirty) save();
  }

  load();

  function signSession(user) {
    const payload = b64uEncode(JSON.stringify({
      u: user.username,
      r: user.role,
      exp: Date.now() + SESSION_TTL_MS,
    }));
    const sig = crypto.createHmac('sha256', secret).update(payload).digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    return `${payload}.${sig}`;
  }

  function verifySession(token) {
    if (!token || typeof token !== 'string') return null;
    const dot = token.indexOf('.');
    if (dot < 0) return null;
    const payload = token.slice(0, dot);
    const sig = token.slice(dot + 1);
    const expected = crypto.createHmac('sha256', secret).update(payload).digest('base64')
      .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    try {
      const a = Buffer.from(sig);
      const b = Buffer.from(expected);
      if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
      const obj = JSON.parse(b64uDecode(payload));
      if (!obj || !obj.u || !obj.exp || Date.now() > obj.exp) return null;
      const user = users.get(String(obj.u).toLowerCase());
      if (!user || user.enabled === false) return null;
      return sanitizeUser(user);
    } catch {
      return null;
    }
  }

  function getAdminUser() {
    for (const u of users.values()) {
      if (u.role === 'admin' && u.enabled !== false) return sanitizeUser(u);
    }
    const first = users.values().next().value;
    return first ? sanitizeUser(first) : null;
  }

  /** 解析目前請求的使用者（本機自動以管理員免登入進入，除非手動點了切換帳號） */
  function resolveRequestUser(req, isLocal) {
    const cookies = parseCookies(req && req.headers && req.headers.cookie);
    if (cookies[COOKIE_NAME]) {
      const u = verifySession(cookies[COOKIE_NAME]);
      if (u) return { authenticated: true, user: u, via: 'session' };
    }
    if (isLocal && cookies[LOGOUT_COOKIE] !== '1') {
      const admin = getAdminUser();
      if (admin) return { authenticated: true, user: admin, via: 'local-auto' };
    }
    return { authenticated: false, user: null, via: 'none' };
  }

  function checkRateLimit(ip) {
    const key = String(ip || 'unknown');
    const now = Date.now();
    const rec = failTracker.get(key);
    if (!rec || now > rec.resetAt) return { ok: true };
    if (rec.count >= 10) return { ok: false, retryAfterSec: Math.ceil((rec.resetAt - now) / 1000) };
    return { ok: true };
  }

  function recordLoginFailure(ip) {
    const key = String(ip || 'unknown');
    const now = Date.now();
    const rec = failTracker.get(key);
    if (!rec || now > rec.resetAt) {
      failTracker.set(key, { count: 1, resetAt: now + 15 * 60 * 1000 });
    } else {
      rec.count++;
    }
  }

  function authenticate(username, password, ip) {
    const rl = checkRateLimit(ip);
    if (!rl.ok) return { ok: false, code: 'RATE_LIMITED', message: `嘗試次數過多，請 ${rl.retryAfterSec} 秒後再試` };
    const uname = String(username || '').trim().toLowerCase();
    const u = users.get(uname);
    if (!u || u.enabled === false || !verifyPassword(password, u.passwordHash)) {
      recordLoginFailure(ip);
      return { ok: false, code: 'INVALID_CREDENTIALS', message: '帳號或密碼錯誤，或帳號尚未開通權限' };
    }
    failTracker.delete(String(ip || 'unknown'));
    const safe = sanitizeUser(u);
    return { ok: true, user: safe, token: signSession(safe) };
  }

  function listUsers() {
    return Array.from(users.values()).map(sanitizeUser);
  }

  function upsertUser({ username, displayName, password, role, enabled, profile }) {
    const uname = String(username || '').trim().toLowerCase();
    if (!USERNAME_RE.test(uname)) {
      return { ok: false, code: 'INVALID_USERNAME', message: '帳號僅限 2–32 位英數字、點號、底線或連字號' };
    }
    const existing = users.get(uname);
    const now = new Date().toISOString();

    if (!existing) {
      if (!password || String(password).length < 6) {
        return { ok: false, code: 'WEAK_PASSWORD', message: '新帳號密碼至少需 6 個字元' };
      }
      const created = {
        username: uname,
        displayName: String(displayName || uname).trim().slice(0, 40),
        role: role === 'admin' ? 'admin' : 'member',
        enabled: enabled !== false,
        passwordHash: hashPassword(password),
        profile: defaultProfile(profile || {}),
        createdAt: now,
        updatedAt: now,
      };
      users.set(uname, created);
      save();
      return { ok: true, created: true, user: sanitizeUser(created) };
    }

    if (displayName !== undefined) existing.displayName = String(displayName || uname).trim().slice(0, 40);
    if (role === 'admin' || role === 'member') {
      // 防止誤將最後一位管理員降級
      if (existing.role === 'admin' && role === 'member') {
        const otherAdmins = Array.from(users.values()).filter((x) => x.role === 'admin' && x.enabled !== false && x.username !== uname);
        if (!otherAdmins.length) return { ok: false, code: 'LAST_ADMIN', message: '系統至少需保留一位啟用中的管理員' };
      }
      existing.role = role;
    }
    if (enabled !== undefined) {
      if (existing.role === 'admin' && enabled === false) {
        const otherAdmins = Array.from(users.values()).filter((x) => x.role === 'admin' && x.enabled !== false && x.username !== uname);
        if (!otherAdmins.length) return { ok: false, code: 'LAST_ADMIN', message: '不可停用最後一位管理員' };
      }
      existing.enabled = !!enabled;
    }
    if (password && String(password).length > 0) {
      if (String(password).length < 6) return { ok: false, code: 'WEAK_PASSWORD', message: '密碼至少需 6 個字元' };
      existing.passwordHash = hashPassword(password);
    }
    if (profile && typeof profile === 'object') {
      existing.profile = defaultProfile(Object.assign({}, existing.profile, profile, {
        modules: Object.assign({}, (existing.profile && existing.profile.modules) || {}, profile.modules || {}),
      }));
    }
    existing.updatedAt = now;
    save();
    return { ok: true, created: false, user: sanitizeUser(existing) };
  }

  function updateOwnProfile(username, { displayName, profile, currentPassword, newPassword }) {
    const uname = String(username || '').trim().toLowerCase();
    const u = users.get(uname);
    if (!u) return { ok: false, code: 'NOT_FOUND', message: '找不到該使用者' };
    if (newPassword) {
      if (!verifyPassword(currentPassword || '', u.passwordHash)) {
        return { ok: false, code: 'WRONG_PASSWORD', message: '目前密碼不正確' };
      }
      if (String(newPassword).length < 6) {
        return { ok: false, code: 'WEAK_PASSWORD', message: '新密碼至少需 6 個字元' };
      }
      u.passwordHash = hashPassword(newPassword);
    }
    if (displayName !== undefined) u.displayName = String(displayName || uname).trim().slice(0, 40);
    if (profile && typeof profile === 'object') {
      // 一般使用者僅可改個人資金、偏好池與 Telegram，不可自行解鎖管理員關閉的模組權限
      const safePatch = {
        equity: profile.equity !== undefined ? profile.equity : u.profile.equity,
        riskPct: profile.riskPct !== undefined ? profile.riskPct : u.profile.riskPct,
        defaultMarket: profile.defaultMarket !== undefined ? profile.defaultMarket : u.profile.defaultMarket,
        defaultPool: profile.defaultPool !== undefined ? profile.defaultPool : u.profile.defaultPool,
        uiMode: profile.uiMode !== undefined ? profile.uiMode : u.profile.uiMode,
        telegramChatId: profile.telegramChatId !== undefined ? profile.telegramChatId : u.profile.telegramChatId,
        modules: u.profile.modules,
      };
      u.profile = defaultProfile(safePatch);
    }
    u.updatedAt = new Date().toISOString();
    save();
    return { ok: true, user: sanitizeUser(u) };
  }

  function deleteUser(username) {
    const uname = String(username || '').trim().toLowerCase();
    const u = users.get(uname);
    if (!u) return { ok: false, code: 'NOT_FOUND', message: '找不到該使用者' };
    if (u.role === 'admin') {
      const otherAdmins = Array.from(users.values()).filter((x) => x.role === 'admin' && x.enabled !== false && x.username !== uname);
      if (!otherAdmins.length) return { ok: false, code: 'LAST_ADMIN', message: '不可刪除最後一位管理員' };
    }
    users.delete(uname);
    save();
    return { ok: true, deleted: uname };
  }

  function buildSessionCookie(token, isHttps) {
    return `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; Path=/; SameSite=Lax; Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}${isHttps ? '; Secure' : ''}`;
  }

  function buildClearCookies(isHttps, markLocalLogout = false) {
    const sec = isHttps ? '; Secure' : '';
    const list = [`${COOKIE_NAME}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${sec}`];
    if (markLocalLogout) {
      list.push(`${LOGOUT_COOKIE}=1; HttpOnly; Path=/; SameSite=Lax; Max-Age=86400${sec}`);
    } else {
      list.push(`${LOGOUT_COOKIE}=; HttpOnly; Path=/; SameSite=Lax; Max-Age=0${sec}`);
    }
    return list;
  }

  return {
    resolveRequestUser,
    authenticate,
    listUsers,
    upsertUser,
    updateOwnProfile,
    deleteUser,
    signSession,
    verifySession,
    buildSessionCookie,
    buildClearCookies,
    defaultProfile,
  };
}

module.exports = {
  createAuthStore,
  hashPassword,
  verifyPassword,
  parseCookies,
  defaultProfile,
  COOKIE_NAME,
};
