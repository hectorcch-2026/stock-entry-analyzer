'use strict';

/**
 * 白名單制登入、個人設定與管理員名單路由（routes/auth.js）
 * ============================================================
 *   GET    /api/auth/me
 *   POST   /api/auth/login
 *   POST   /api/auth/logout
 *   POST   /api/auth/local-admin     （僅本機：切回自動管理員）
 *   PATCH  /api/auth/profile         （更新本人偏好與密碼）
 *   GET    /api/admin/users          （管理員：列出白名單）
 *   POST   /api/admin/users          （管理員：新增或更新成員）
 *   DELETE /api/admin/users/:user    （管理員：移除成員）
 */

const telegram = require('../lib/telegram');
const userTgDispatcher = require('../lib/user-tg-dispatcher');

function isHttpsReq(req) {
  return String((req.headers && req.headers['x-forwarded-proto']) || '').toLowerCase() === 'https';
}

function clientIp(req) {
  const xff = req.headers && req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return (req.socket && req.socket.remoteAddress) || 'unknown';
}

module.exports = async function handleAuthRoutes(req, res, pathname, q, ctx) {
  const { authStore, currentUser, authVia, isLocalRequest, sendJSON, sendError, readBody } = ctx;
  if (!authStore) return false;

  const isLocal = typeof isLocalRequest === 'function' ? isLocalRequest(req) : false;
  const https = isHttpsReq(req);

  if (pathname === '/api/auth/me' && req.method === 'GET') {
    return sendJSON(res, 200, {
      ok: true,
      authenticated: !!currentUser,
      user: currentUser || null,
      via: authVia || 'none',
      isLocal,
    });
  }

  if (pathname === '/api/auth/login' && req.method === 'POST') {
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {
      return sendError(res, 400, 'BAD_JSON', '無效的 JSON 格式');
    }
    const r = authStore.authenticate(body.username, body.password, clientIp(req));
    if (!r.ok) {
      return sendError(res, r.code === 'RATE_LIMITED' ? 429 : 401, r.code, r.message);
    }
    const cookies = [
      authStore.buildSessionCookie(r.token, https),
      ...authStore.buildClearCookies(https, false).slice(1),
    ];
    res.setHeader('Set-Cookie', cookies);
    return sendJSON(res, 200, { ok: true, authenticated: true, user: r.user });
  }

  if (pathname === '/api/auth/logout' && req.method === 'POST') {
    res.setHeader('Set-Cookie', authStore.buildClearCookies(https, isLocal));
    return sendJSON(res, 200, { ok: true, authenticated: false, isLocal });
  }

  if (pathname === '/api/auth/local-admin' && req.method === 'POST') {
    if (!isLocal) return sendError(res, 403, 'FORBIDDEN', '僅限本機連線使用');
    res.setHeader('Set-Cookie', authStore.buildClearCookies(https, false));
    return sendJSON(res, 200, { ok: true });
  }

  if (pathname === '/api/auth/profile' && (req.method === 'PATCH' || req.method === 'POST')) {
    if (!currentUser) return sendError(res, 401, 'UNAUTHORIZED', '請先登入');
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {
      return sendError(res, 400, 'BAD_JSON', '無效的 JSON 格式');
    }
    const r = authStore.updateOwnProfile(currentUser.username, body);
    if (!r.ok) return sendError(res, 400, r.code, r.message);
    return sendJSON(res, 200, { ok: true, user: r.user });
  }

  if (pathname === '/api/auth/tg-test' && req.method === 'POST') {
    if (!currentUser) return sendError(res, 401, 'UNAUTHORIZED', '請先登入');
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {}
    const cid = String(body.telegramChatId || (currentUser.profile && currentUser.profile.telegramChatId) || '').trim();
    if (!userTgDispatcher.isValidChatId(cid)) {
      return sendError(res, 400, 'INVALID_TG_ID', '請輸入有效的數字 Telegram Chat ID（可於 @stock_price_reminder_bot 輸入 /id 取得）');
    }
    const msg = `✅ <b>綁定測試成功！</b>\n帳號：<code>${currentUser.username}</code>（${currentUser.displayName || currentUser.username}）\n之後你在網頁設定的自選到價提醒與專屬策略精選，都會直接私訊推送到這裡。`;
    const r = await telegram.sendMessage(cid, msg, { parseMode: 'HTML' });
    if (r && r.ok === false) {
      return sendError(res, 400, 'TG_SEND_FAILED', r.error || '發送失敗，請確認已先在 @stock_price_reminder_bot 按過 /start');
    }
    return sendJSON(res, 200, { ok: true, chatId: cid });
  }

  if (pathname === '/api/auth/tg-digest' && req.method === 'POST') {
    if (!currentUser) return sendError(res, 401, 'UNAUTHORIZED', '請先登入');
    const r = await userTgDispatcher.sendPersonalizedPoolDigest(currentUser, {
      analyzer: ctx.analyzer,
      datasource: ctx.datasource,
    });
    if (!r.ok) return sendError(res, 400, r.code || 'DIGEST_FAILED', r.message);
    return sendJSON(res, 200, r);
  }

  if (pathname === '/api/admin/tg-broadcast-digests' && req.method === 'POST') {
    if (!currentUser || currentUser.role !== 'admin') {
      return sendError(res, 403, 'ADMIN_REQUIRED', '僅限管理員發送分人精選推送');
    }
    const r = await userTgDispatcher.broadcastPersonalizedDigests({
      authStore,
      analyzer: ctx.analyzer,
      datasource: ctx.datasource,
    });
    return sendJSON(res, 200, r);
  }

  if (pathname === '/api/admin/users' && req.method === 'GET') {
    if (!currentUser || currentUser.role !== 'admin') {
      return sendError(res, 403, 'ADMIN_REQUIRED', '僅限管理員檢視使用者名單');
    }
    return sendJSON(res, 200, { ok: true, users: authStore.listUsers() });
  }

  if (pathname === '/api/admin/users' && (req.method === 'POST' || req.method === 'PUT')) {
    if (!currentUser || currentUser.role !== 'admin') {
      return sendError(res, 403, 'ADMIN_REQUIRED', '僅限管理員編輯使用者名單');
    }
    let body = {};
    try { body = JSON.parse((await readBody(req)) || '{}'); } catch {
      return sendError(res, 400, 'BAD_JSON', '無效的 JSON 格式');
    }
    const r = authStore.upsertUser(body);
    if (!r.ok) return sendError(res, 400, r.code, r.message);
    return sendJSON(res, 200, { ok: true, created: r.created, user: r.user, users: authStore.listUsers() });
  }

  if (pathname.startsWith('/api/admin/users/') && req.method === 'DELETE') {
    if (!currentUser || currentUser.role !== 'admin') {
      return sendError(res, 403, 'ADMIN_REQUIRED', '僅限管理員移除使用者');
    }
    const target = decodeURIComponent(pathname.slice('/api/admin/users/'.length)).trim();
    if (!target) return sendError(res, 400, 'BAD_USERNAME', '缺少帳號名稱');
    const r = authStore.deleteUser(target);
    if (!r.ok) return sendError(res, 400, r.code, r.message);
    return sendJSON(res, 200, { ok: true, deleted: r.deleted, users: authStore.listUsers() });
  }

  return false;
};
