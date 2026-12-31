/**
 * Target /manage: 登录、登出与会话签发
 */

'use strict';

const { profileError, hashToken } = require('../../config/profiles');
const { maskIpForLog } = require('../../infra/ip');
const {
  ensureManageRuntime,
  isSecureRequest,
  isTransportAllowed,
  getSessionCookieName,
  writeAudit,
  loginRateStatus,
  recordLoginFailure,
  buildSessionPayload
} = require('./runtime');
const { MAX_BODY_BYTES } = require('./constants');
const {
  isPlainObject,
  generateSecret,
  buildCookie,
  buildClearCookie,
  getClientIpForRequest,
  readJsonBody,
  sendBodyError,
  sendJson,
  sendError
} = require('./http');

async function handleLogin(ctx, req, res, settings) {
  const state = ensureManageRuntime(ctx);
  const clientIp = getClientIpForRequest(ctx, req);
  const now = settings.now();
  const secure = isSecureRequest(ctx, req, settings);
  if (!isTransportAllowed(ctx, settings, secure)) {
    sendError(res, 403, [profileError('https-required', 'transport', '非回环部署的 /manage 登录需要 HTTPS 或显式开启 allowInsecureHttp')]);
    return;
  }

  const blocked = loginRateStatus(state, clientIp, settings, now);
  if (blocked.limited) {
    writeAudit(ctx, settings, {
      action: 'login_failed', profileId: null, result: 'rate_limited', ip: clientIp
    });
    sendError(res, 429, [profileError('rate-limited', 'token', '登录尝试过于频繁，请稍后重试')], {
      'Retry-After': String(blocked.retryAfterSec)
    });
    return;
  }

  const body = await readJsonBody(req, { maxBytes: MAX_BODY_BYTES, allowEmpty: false });
  if (!body.ok) {
    sendBodyError(res, body);
    return;
  }
  const tokenRaw = isPlainObject(body.value) ? body.value.token : undefined;
  const token = typeof tokenRaw === 'string' ? tokenRaw.trim() : '';
  const hashed = token ? hashToken(token) : '';
  const runtime = hashed ? ctx.tokenIndex.get(hashed) : null;
  const valid = Boolean(token && token.length <= 512 && runtime && !runtime.disabled && runtime.tokenHash === hashed);

  if (!valid) {
    recordLoginFailure(state, clientIp, settings, settings.now());
    writeAudit(ctx, settings, {
      action: 'login_failed',
      profileId: runtime ? runtime.id : null,
      result: 'failed',
      tokenHashPrefix: hashed ? hashed.slice(0, 19) : '',
      ip: clientIp
    });
    ctx.serverLogger.warn(`🛑 /manage 登录失败 <- ${maskIpForLog(clientIp)}`);
    sendError(res, 401, [profileError('invalid-token', 'token', '无效的凭据或账号已停用')]);
    return;
  }

  state.loginFailures.delete(clientIp);
  for (const [sid, existing] of state.sessions) {
    if (existing.profileId === runtime.id) state.sessions.delete(sid);
  }

  const createdAt = settings.now();
  const sid = generateSecret(32);
  const csrfToken = generateSecret(32);
  const session = {
    id: sid,
    profileId: runtime.id,
    runtime,
    tokenHash: runtime.tokenHash,
    csrfToken,
    createdAt,
    lastSeenAt: createdAt,
    expiresAt: Math.min(createdAt + settings.sessionIdleMs, createdAt + settings.sessionAbsoluteMs)
  };
  state.sessions.set(sid, session);
  writeAudit(ctx, settings, {
    action: 'login', profileId: runtime.id, result: 'ok', ip: clientIp
  });
  ctx.serverLogger.info(`🔐 /manage 登录成功：profile「${runtime.id}」<- ${maskIpForLog(clientIp)}`);

  sendJson(res, 200, buildSessionPayload(session, runtime, settings), {
    'Set-Cookie': buildCookie(
      getSessionCookieName(secure),
      sid,
      secure,
      Math.floor(settings.sessionAbsoluteMs / 1000)
    )
  });
}

function handleLogout(ctx, req, res, settings, auth, clientIp) {
  const state = ensureManageRuntime(ctx);
  state.sessions.delete(auth.sid);
  writeAudit(ctx, settings, {
    action: 'logout', profileId: auth.runtime.id, result: 'ok', ip: clientIp
  });
  sendJson(res, 200, { ok: true }, {
    'Set-Cookie': buildClearCookie(getSessionCookieName(auth.secure), auth.secure)
  });
}

module.exports = {
  handleLogin,
  handleLogout
};
